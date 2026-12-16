const fs = require('fs');

/**
 * all settings, read once from the environment at startup
 */

// interval time period
const MAX_RECONCILE_WAIT = process.env.MAX_RECONCILE_WAIT || 60 * 1000;

// route table
const TABLE_WEIGHT = process.env.TABLE_WEIGHT || 20;
const TABLE_NAME = TABLE_WEIGHT;

// rules
const RULE_PRIORITY = process.env.RULE_PRIORITY || 20;

/**
 * This value should be in hex format to match the output of the ip command
 */
const RULE_FWMARK = process.env.RULE_FWMARK;

// properties every managed rule must have
const RULE_PROPS = { table: TABLE_NAME, priority: RULE_PRIORITY };
if (RULE_FWMARK) {
  RULE_PROPS['fwmark'] = RULE_FWMARK;
}

// RULE_PROPS converted to ip arg syntax for ease of use
const RULE_ARGS = [];
for (const property in RULE_PROPS) {
  RULE_ARGS.push(property, RULE_PROPS[property]);
}

// route settings
const PEER_WEIGHT = process.env.PEER_WEIGHT || 100;
const DESTINATION = 'default';

// metallb settings
const K8S_NAMESPACE_FILE =
  '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

/**
 * explicit setting, else the namespace the agent is running in, else the
 * metallb default
 */
function resolveMetalLBNamespace() {
  let ns = process.env.METALLB_NAMESPACE;

  // if running in k8s determine using file
  if (!ns && fs.existsSync(K8S_NAMESPACE_FILE)) {
    ns = fs.readFileSync(K8S_NAMESPACE_FILE, {
      encoding: 'utf8',
      flag: 'r'
    });
  }

  // fallback to default ns
  return ns || 'metallb-system';
}

const METALLB_NAMESPACE = resolveMetalLBNamespace();

const NODE_NAME = process.env.NODE_NAME;

const PRE_RECONCILE_SCRIPT_PATH = process.env.PRE_RECONCILE_SCRIPT_PATH;
const POST_RECONCILE_SCRIPT_PATH = process.env.POST_RECONCILE_SCRIPT_PATH;

// remove nexthops whose frr-k8s BGP sessions are down
const FRRK8S_SESSION_HEALTH = process.env.FRRK8S_SESSION_HEALTH == '1';
const FRRK8S_SESSION_HEALTH_HOLDDOWN =
  process.env.FRRK8S_SESSION_HEALTH_HOLDDOWN || 30 * 1000;

// run modes
const ONESHOT = process.env.ONESHOT == '1';
const CLEAN_AND_EXIT = process.env.CLEANANDEXIT == '1';

module.exports = {
  MAX_RECONCILE_WAIT,
  TABLE_WEIGHT,
  TABLE_NAME,
  RULE_PRIORITY,
  RULE_FWMARK,
  RULE_PROPS,
  RULE_ARGS,
  PEER_WEIGHT,
  DESTINATION,
  METALLB_NAMESPACE,
  NODE_NAME,
  PRE_RECONCILE_SCRIPT_PATH,
  POST_RECONCILE_SCRIPT_PATH,
  FRRK8S_SESSION_HEALTH,
  FRRK8S_SESSION_HEALTH_HOLDDOWN,
  ONESHOT,
  CLEAN_AND_EXIT
};
