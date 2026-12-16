const _ = require('lodash');
const cp = require('child_process');
const AsyncMutex = require('async-mutex');
const config = require('./lib/config');
const { addressesToSubnets } = require('./lib/addresses');
const IpCommand = require('./lib/ip').IpCommand;
const KubeConfig = require('./lib/k8s').KubeConfig;
const logger = require('./lib/logger').logger;
const { METALLB_RESOURCES, resolveMetalLBState } = require('./lib/metallb');
const ManagedWatch = require('./lib/watch').ManagedWatch;
const PeerSessionHealth = require('./lib/peer-health').PeerSessionHealth;
const RouteTable = require('./lib/route-table').RouteTable;

const kc = new KubeConfig();
kc.loadFromDefault();

const ip = new IpCommand({ logger });
const mutex = new AsyncMutex.Mutex();

const routeTable = new RouteTable({
  ip,
  logger,
  table: config.TABLE_NAME,
  destination: config.DESTINATION,
  defaultWeight: config.PEER_WEIGHT,
  ruleProps: config.RULE_PROPS,
  ruleArgs: config.RULE_ARGS
});

// globals
let metallb_loaded = false;

/**
 * [ '172.29.0.1', '172.29.0.3' ]
 */
let metallb_peers = [];

// { "<ip>": <weight>}
let metallb_peer_weights = {};

/**
 * the BGPPeer(s) behind each nexthop (may differ due to metallb-nra/address)
 * { "<nexthop ip>": [{ address: "<peer ip>", healthCheck: true }] }
 */
let metallb_peer_sources = {};

/**
 * [ '192.168.57.0/24', '192.168.58.10-192.168.58.30' ]
 */
let metallb_addresses = [];

// discovered metallb api resources, in METALLB_RESOURCES order
let metallb_resources = [];

// only populated when FRRK8S_SESSION_HEALTH is enabled and supported
let peer_health = null;
let peer_health_timer = null;

// all active ManagedWatch instances
const watches = [];

/**
 * run a pre/post reconcile script, failures are logged but not fatal
 */
function runHook(name, path) {
  if (!path) {
    return;
  }

  logger.verbose(`executing ${name}: ${path}`);
  const res = cp.spawnSync(path, [], {
    timeout: 10 * 1000
  });

  const message = `executed ${path}: code=${res.status}, signal=${res.signal}, stdout=${res.stdout}, stderr=${res.stderr}`;
  if (res.status != 0) {
    logger.warn(message);
  } else {
    logger.debug(message);
  }
}

/**
 * run the reconciliation loop with mutex to prevent overlapping
 *
 * this process is technically independent from any updated metallb/cluster
 * data as nodes may have out of band logic erroneously messing with the
 * routing table
 */
async function _reconcile() {
  logger.verbose('reconcile invoked');
  // cancel any pending
  mutex.cancel();

  // immediately make copies of global vars to avoid race conditions
  let peers = [...new Set(metallb_peers)];
  const peerWeights = Object.assign({}, metallb_peer_weights);
  const addresses = [...new Set(metallb_addresses)];

  if (peer_health && metallb_loaded) {
    const res = peer_health.filter(peers, metallb_peer_sources);
    peers = res.nexthops;

    // re-evaluate once a hold-down expires
    clearTimeout(peer_health_timer);
    peer_health_timer = null;
    if (res.recheckIn !== null) {
      peer_health_timer = setTimeout(() => {
        reconcile();
      }, res.recheckIn + 100);
    }
  }

  // run exclusive
  try {
    await mutex.runExclusive(async () => {
      logger.info('starting reconcile process');
      // prevent disastrous operations before data has actually been loaded up
      if (!metallb_loaded) {
        logger.info('skipping reconcile, metallb data not yet loaded');
        return;
      }

      runHook('PRE_RECONCILE_SCRIPT_PATH', config.PRE_RECONCILE_SCRIPT_PATH);

      await routeTable.syncRoutes(peers, peerWeights);
      await routeTable.syncRules(
        addressesToSubnets(addresses, logger),
        peers.length > 0
      );

      runHook('POST_RECONCILE_SCRIPT_PATH', config.POST_RECONCILE_SCRIPT_PATH);

      logger.info('reconcile finished');
      if (config.ONESHOT) {
        logger.info('exiting due to ONESHOT');
        process.exit(0);
      }
    });
  } catch (e) {
    if (e === AsyncMutex.E_CANCELED) {
      logger.verbose('reconcile canceled');
    } else {
      logger.error('unexpected error', e);
    }
  }
}

// NOTE: if all previous runs complete in less than the throttle period then
// this may invoke more frequently than the period
const reconcile = _.throttle(_reconcile, 1000 * 3, {
  leading: true,
  trailing: true
});

/**
 * fetch the metallb CRDs and populate the global vars of peers etc so when
 * reconcile happens it has valid/fresh data
 */
async function _processMetalLBCRDData(options = {}) {
  await mutex.waitForUnlock();

  // MetalLB currently only watches CRDs in the deployed namespace
  const lists = [];
  for (const resource of metallb_resources) {
    lists.push(
      await kc.getAll(
        `/apis/${resource.groupVersion}/namespaces/${config.METALLB_NAMESPACE}/${resource.name}`
      )
    );
  }
  const [peers, pools, advertisements] = lists;

  const state = await resolveMetalLBState(
    { peers, pools, advertisements },
    {
      getNode: async () => {
        const res = await kc.makeHttpRestRequest(
          `/api/v1/nodes/${config.NODE_NAME}`,
          'GET'
        );
        return res.body;
      },
      assertLabelSelector: (apiObj, selector) => {
        return kc.assertLabelSelector(apiObj, selector);
      },
      logger
    }
  );

  // atomic swap — only update globals after all data is successfully fetched
  metallb_peers = state.peers;
  metallb_peer_weights = state.peerWeights;
  metallb_peer_sources = state.peerSources;
  metallb_addresses = state.addresses;
  metallb_loaded = true;

  // NOTE: this is here to make 'trailing' invocations atomic
  if (options.reconcile) {
    await reconcile();
  }
}

let processMetalLBCRDDataRetryTimer = null;

/**
 * never reject: 'trailing' throttled invocations are fired from a timer with
 * no caller awaiting the result, so a rejection (ie: 429 from an overloaded
 * api server) would crash the process as an unhandled rejection
 */
async function _safeProcessMetalLBCRDData(options = {}) {
  clearTimeout(processMetalLBCRDDataRetryTimer);
  processMetalLBCRDDataRetryTimer = null;
  try {
    await _processMetalLBCRDData(options);
  } catch (e) {
    // jitter to avoid every node retrying in lockstep
    const wait = Math.floor(10 * 1000 + Math.random() * 20 * 1000);
    logger.error(
      `failed to process metallb crd data, retrying in ${wait}ms: ${e}`
    );
    processMetalLBCRDDataRetryTimer = setTimeout(() => {
      processMetalLBCRDData(options);
    }, wait);
  }
}

const processMetalLBCRDData = _.throttle(_safeProcessMetalLBCRDData, 1000 * 5, {
  leading: true,
  trailing: true
});

/**
 * shared error handling for all watches
 */
function handleWatchError(e) {
  switch (e && e.code) {
    case 'ECONNREFUSED':
      logger.error('k8s api refused connection, exiting: %s', e);
      process.exit(1);
  }

  // retrying will not fix missing/invalid credentials or rbac, without data
  // reconciles are skipped entirely so exit to make the problem visible
  switch (e && e.statusCode) {
    case 401:
    case 403:
      logger.error('k8s api denied access, exiting: %s', e);
      process.exit(1);
  }
}

/**
 * create a watch which refreshes the metallb data on any change
 *
 * each watch is a single long-lived loop which handles its own reconnects,
 * dead peer detection, and backoff
 */
function createMetalLBWatch(
  path,
  queryParams = {},
  shouldProcess = () => true
) {
  const watch = new ManagedWatch(kc, {
    path,
    queryParams,
    logger,
    onSync: async items => {
      // let the filter observe current state (return value is irrelevant)
      for (const item of items) {
        shouldProcess('SYNC', item);
      }
      // a (re)list may have missed events, refresh everything
      await processMetalLBCRDData({ reconcile: true });
    },
    onEvent: async (type, apiObj) => {
      if (!shouldProcess(type, apiObj)) {
        return;
      }

      const name = _.get(apiObj, 'metadata.name');
      switch (type) {
        case 'ADDED':
        case 'MODIFIED':
          logger.info(`${watch.name} (${name}) added/modified`);
          await processMetalLBCRDData({ reconcile: true });
          break;
        case 'DELETED':
          logger.warn(`${watch.name} (${name}) deleted from watch`);
          await processMetalLBCRDData({ reconcile: true });
          break;
        default:
          logger.error(`unknown operation on ${watch.name} watch: %s`, type);
          break;
      }
    },
    onError: handleWatchError
  });

  watches.push(watch);
  watch.start();

  return watch;
}

/**
 * watch the metallb crds, and the local node for bgppeer nodeSelectors
 */
async function setupMetalLBWatches() {
  metallb_resources = await kc.requireAPIResources(
    'metallb.io',
    METALLB_RESOURCES,
    resourceName => {
      return `metallb CRD ${resourceName}.metallb.io is not available, is metallb installed?`;
    }
  );

  logger.info(`starting crd watches`);
  for (const resource of metallb_resources) {
    createMetalLBWatch(
      `/apis/${resource.groupVersion}/namespaces/${config.METALLB_NAMESPACE}/${resource.name}`
    );
  }

  if (config.NODE_NAME) {
    // node labels are relevant for bgppeer nodeSelectors
    // only label changes are relevant, ignore status heartbeats etc
    let lastLabels;
    createMetalLBWatch(
      '/api/v1/nodes',
      { fieldSelector: `metadata.name=${config.NODE_NAME}` },
      (type, apiObj) => {
        const labels = _.get(apiObj, 'metadata.labels', {});
        // SYNC (list) seeds the labels so the first heartbeat is ignored
        if (type == 'MODIFIED' && _.isEqual(labels, lastLabels)) {
          return false;
        }
        lastLabels = labels;
        return true;
      }
    );
  }
}

/**
 * watch frr-k8s BGPSessionState for the local node
 *
 * throws (exiting the process) when frr-k8s is not in use
 */
async function setupFRRK8sSessionHealth() {
  if (!config.NODE_NAME) {
    logger.warn('FRRK8S_SESSION_HEALTH requires NODE_NAME, disabled');
    return;
  }

  // explicitly enabled but unusable is a misconfiguration, fail loudly
  const [resource] = await kc.requireAPIResources(
    'frrk8s.metallb.io',
    ['bgpsessionstates'],
    () => {
      return 'FRRK8S_SESSION_HEALTH enabled but bgpsessionstates.frrk8s.metallb.io is not available';
    }
  );

  logger.info(`starting frr-k8s session health watch`);
  peer_health = new PeerSessionHealth({
    logger,
    holdDown: Number(config.FRRK8S_SESSION_HEALTH_HOLDDOWN)
  });

  // frr-k8s writes the state into the namespace it is deployed to, which is
  // the metallb namespace when deployed as part of metallb
  const watch = new ManagedWatch(kc, {
    path: `/apis/${resource.groupVersion}/namespaces/${config.METALLB_NAMESPACE}/bgpsessionstates`,
    queryParams: {
      labelSelector: `frrk8s.metallb.io/node=${config.NODE_NAME}`
    },
    logger,
    onSync: async items => {
      if (peer_health.sync(items)) {
        await reconcile();
      }
    },
    onEvent: async (type, apiObj) => {
      if (peer_health.update(type, apiObj)) {
        const status = _.get(apiObj, 'status', {});
        logger.info(
          `bgp session ${status.peer} ${type.toLowerCase()}: bgp=${
            status.bgpStatus
          } bfd=${status.bfdStatus}`
        );
        await reconcile();
      }
    },
    onError: handleWatchError
  });
  watches.push(watch);
  watch.start();
}

/**
 * node does not get default signal handling when running as pid 1 (ie: in a
 * container without an init process) so explicitly exit on termination
 */
function installSignalHandlers() {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      logger.info(`received ${signal}, exiting`);
      for (const watch of watches) {
        watch.stop();
      }

      // give an in-progress reconcile a moment to finish
      await Promise.race([
        mutex.waitForUnlock(),
        new Promise(resolve => setTimeout(resolve, 5 * 1000))
      ]);
      process.exit(0);
    });
  }
}

/**
 * periodically reconcile to correct out of band changes to the table/rules
 */
function startReconcileInterval() {
  if (config.MAX_RECONCILE_WAIT > 0) {
    const wait = Math.max(config.MAX_RECONCILE_WAIT, 1000);
    setInterval(async () => {
      logger.info('reconciling due to max wait');
      await reconcile();
    }, wait);
  }
}

installSignalHandlers();

// start the run loop
(async () => {
  if (config.CLEAN_AND_EXIT) {
    logger.info('cleaning and exiting');
    await routeTable.clear();
    process.exit(0);
  }

  // first so a misconfiguration exits before anything else is started
  if (config.FRRK8S_SESSION_HEALTH) {
    await setupFRRK8sSessionHealth();
  }

  // metallb is configured exclusively via CRDs
  await setupMetalLBWatches();

  startReconcileInterval();

  // manually trigger the first reconcile
  await reconcile();
})().catch(e => {
  logger.error('uncaught error', e);
  process.exit(1);
});
