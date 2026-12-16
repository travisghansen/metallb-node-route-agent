const _ = require('lodash');

// the metallb CRDs the agent consumes, in watch creation order
const METALLB_RESOURCES = ['bgppeers', 'ipaddresspools', 'bgpadvertisements'];

const FALSE_VALUES = ['0', 'false', 'no'];

/**
 * label selectors are OR'd, true if *any* of them matches
 */
async function matchesAnySelector(apiObj, selectors, options) {
  for (const selector of selectors) {
    options.logger.debug(
      `asserting ${options.kind} labelSelector %j`,
      selector
    );
    if (await options.assertLabelSelector(apiObj, selector)) {
      return true;
    }
  }
  return false;
}

/**
 * translate metallb CRDs into the effective state for this node
 *
 * peers:
 *  - spec.nodeSelectors must match the node (if set)
 *  - metallb-nra/enabled: "false" excludes the peer
 *  - metallb-nra/address: "<ip>" uses <ip> as the nexthop instead of the peer
 *    address (ie: a VIP in front of several peers)
 *  - metallb-nra/session-health: "false" excludes the peer from health checks
 *
 * addresses:
 *  - all addresses of every pool selected by any advertisement, an
 *    advertisement without ipAddressPools and ipAddressPoolSelectors selects
 *    all pools
 *
 * @param {*} crds { peers, pools, advertisements } as listed from the api
 * @param {*} options
 * @param {function} options.getNode resolves the node object, only invoked
 *   when a peer has nodeSelectors
 * @param {function} options.assertLabelSelector (apiObj, selector) => bool
 * @param {*} options.logger
 * @returns {*} { peers, peerWeights, peerSources, addresses }
 */
async function resolveMetalLBState(crds, options) {
  const { getNode, assertLabelSelector, logger } = options;
  const peers = [];
  const peerWeights = {};
  const peerSources = {};
  const addresses = [];

  for (const peer of crds.peers) {
    const labels = _.get(peer, 'metadata.labels', {});
    const peerAddress = peer.spec.peerAddress;

    // https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/#resources-that-support-set-based-requirements
    const nodeSelectors = _.get(peer, 'spec.nodeSelectors');
    if (Array.isArray(nodeSelectors) && nodeSelectors.length > 0) {
      const node = await getNode();
      if (
        !(await matchesAnySelector(node, nodeSelectors, {
          kind: 'peer',
          assertLabelSelector,
          logger
        }))
      ) {
        logger.info(`ignoring peer %s due to nodeSelectors`, peerAddress);
        continue;
      }
    }

    let label = 'metallb-nra/enabled';
    if (label in labels && FALSE_VALUES.includes(labels[label])) {
      logger.info(`ignoring peer %s due to ${label} label`, peerAddress);
      continue;
    }

    label = 'metallb-nra/address';
    let address = peerAddress;
    if (label in labels) {
      address = labels[label];
      logger.info(
        `rewriting peer (%s) address from %s to %s due to ${label} label`,
        peer.metadata.name,
        peerAddress,
        address
      );
    }

    label = 'metallb-nra/weight';
    if (label in labels) {
      // TODO: there currently is no way to query the weight which make comparison impossible
      // disabling for now until a proper solution is in place
      // peerWeights[address] = labels[label];
    }

    // track the real peer(s) behind the nexthop for session health checks
    label = 'metallb-nra/session-health';
    peerSources[address] = peerSources[address] || [];
    peerSources[address].push({
      address: peerAddress,
      healthCheck: !FALSE_VALUES.includes(labels[label])
    });

    peers.push(address);
  }

  /**
   * NOTE: purposely ignoring spec.nodeSelectors here for DSR-like scenarios
   */
  for (const advertisement of crds.advertisements) {
    const ipAddressPools = _.get(advertisement, 'spec.ipAddressPools') || [];
    const ipAddressPoolSelectors =
      _.get(advertisement, 'spec.ipAddressPoolSelectors') || [];

    // empty selection means select all pools
    if (ipAddressPools.length == 0 && ipAddressPoolSelectors.length == 0) {
      for (const pool of crds.pools) {
        addresses.push(...pool.spec.addresses);
      }
      continue;
    }

    // NOTE: ipAddressPools and ipAddressPoolSelectors are combined logically so if *either* passes the pool should be included
    for (const poolName of ipAddressPools) {
      for (const pool of crds.pools) {
        if (poolName == pool.metadata.name) {
          addresses.push(...pool.spec.addresses);
        }
      }
    }

    if (ipAddressPoolSelectors.length > 0) {
      for (const pool of crds.pools) {
        if (
          await matchesAnySelector(pool, ipAddressPoolSelectors, {
            kind: 'pool',
            assertLabelSelector,
            logger
          })
        ) {
          addresses.push(...pool.spec.addresses);
        } else {
          logger.debug(
            `pool %s does not match ipAddressPoolSelectors`,
            pool.metadata.name
          );
        }
      }
    }
  }

  return {
    peers: [...new Set(peers)],
    peerWeights,
    peerSources,
    addresses: [...new Set(addresses)]
  };
}

module.exports.METALLB_RESOURCES = METALLB_RESOURCES;
module.exports.resolveMetalLBState = resolveMetalLBState;
