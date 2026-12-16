const { IpAddress, IpRange } = require('cidr-calc');

// TODO: make this work with ipv6
const CIDR_RE = /^([0-9]{1,3}\.){3}[0-9]{1,3}(\/([0-9]|[1-2][0-9]|3[0-2]))?$/;

/**
 * convert metallb pool addresses to a unique list of cidrs
 *
 * pool addresses are either cidrs (<ip>/<len>) or ranges (<ip low>-<ip high>),
 * ranges are expanded to the cidrs covering the range, invalid entries are
 * logged and skipped
 *
 * @param {string[]} addresses
 * @param {*} logger
 * @returns {string[]}
 */
function addressesToSubnets(addresses, logger) {
  const subnets = [];
  for (const address of addresses) {
    // sanity check cidr entries
    if (address.includes('/')) {
      if (CIDR_RE.test(address)) {
        subnets.push(address);
      } else {
        logger.error('failed to parse address: %s', address);
      }
    }

    // convert ranges to applicable cidrs
    if (address.includes('-')) {
      const parts = address.split('-');
      try {
        const ipRange = new IpRange(
          IpAddress.of(parts[0]),
          IpAddress.of(parts[1])
        );
        for (const cidr of ipRange.toCidrs()) {
          subnets.push(`${cidr.prefix}/${cidr.prefixLen}`);
        }
      } catch (e) {
        logger.error('failed to parse address: %s', address);
      }
    }
  }

  return [...new Set(subnets)];
}

module.exports.addressesToSubnets = addressesToSubnets;
