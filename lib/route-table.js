/**
 * manages a dedicated routing table along with all rules referencing it
 *
 * the table is assumed to be entirely owned by the agent, any routes/rules not
 * matching the desired state are considered imposters and removed
 */
class RouteTable {
  /**
   * @param {*} options
   * @param {*} options.ip IpCommand instance
   * @param {*} options.logger
   * @param {*} options.table table name/number
   * @param {string} options.destination route destination (ie: default)
   * @param {*} options.defaultWeight nexthop weight when not set per peer
   * @param {object} options.ruleProps properties every managed rule must have
   * @param {Array} options.ruleArgs ruleProps in ip arg syntax
   */
  constructor(options = {}) {
    this.ip = options.ip;
    this.logger = options.logger;
    this.table = options.table;
    this.destination = options.destination;
    this.defaultWeight = options.defaultWeight;
    this.ruleProps = options.ruleProps;
    this.ruleArgs = options.ruleArgs;
  }

  /**
   * properties identifying the managed rule for a subnet
   */
  ruleLookup(subnet) {
    const [src, srclen] = subnet.split('/');
    return Object.assign({ src, srclen }, this.ruleProps);
  }

  /**
   * ensure the table holds a single route to the destination via all peers
   *
   * empty peers removes the route along with all rules referencing the table
   *
   * @param {string[]} peers
   * @param {object} peerWeights { "<ip>": <weight> }
   */
  async syncRoutes(peers, peerWeights = {}) {
    const { ip, logger, table, destination } = this;

    if (peers.length == 0) {
      // remove the rule(s)
      logger.warn('empty peers, removing all rules referencing routing table');
      await ip.clearRulesByTable(table);

      // delete rule from table
      logger.warn('empty peers, removing all entries from routing table');
      try {
        await ip.exec(['route', 'del', destination, 'table', table]);
      } catch (e) {
        // 2 = rule already deleted from table
        if (e.code != 2) {
          throw e;
        }
      }
      return;
    }

    let routes;
    try {
      routes = (await ip.exec(['route', 'show', 'table', table])).parsed;
    } catch (e) {
      // exists but no entries yet in kernel land
      if (e.code == 2) {
        routes = [];
      } else {
        throw e;
      }
    }

    let currentGateways = [];
    for (const route of routes) {
      if (route.dst != destination) {
        logger.warn(
          'removing imposeter route: %s from table %s',
          route.dst,
          table
        );
        await ip.exec(['route', 'del', route.dst, 'table', table]);
        continue;
      }

      if (route.gateway) {
        currentGateways.push(route.gateway);
      }
      for (const hop of route.nexthops || []) {
        if (hop.gateway) {
          currentGateways.push(hop.gateway);
        }
      }
    }

    currentGateways = [...new Set(currentGateways)];
    const intersection = peers.filter(x => currentGateways.includes(x));
    if (
      intersection.length == peers.length &&
      currentGateways.length == peers.length
    ) {
      // everything seems to be in order
      return;
    }

    logger.info(
      'setting routing rule %s for table %s (%d) with peers %s',
      destination,
      table,
      table,
      peers.join(', ')
    );
    const args = ['route', 'replace', destination, 'table', table];
    for (const peer of peers) {
      args.push(
        'nexthop',
        'via',
        peer,
        'weight',
        peerWeights[peer] ? peerWeights[peer] : this.defaultWeight
      );
    }
    await ip.exec(args);
  }

  /**
   * ensure exactly one rule per subnet directs traffic to the table
   *
   * without peers there is no route so syncRoutes has already removed all
   * rules, without subnets all rules are removed
   *
   * @param {string[]} subnets
   * @param {boolean} hasPeers
   */
  async syncRules(subnets, hasPeers) {
    const { ip, logger, table } = this;

    const rules = (await ip.exec(['rule', 'show', 'table', table])).parsed;

    if (subnets.length == 0 || !hasPeers) {
      // only clean if peers is > 0 because if 0 rules are already wiped with
      // earlier logic
      if (hasPeers) {
        logger.warn(
          'empty subnets, removing all rules referencing routing table %s (%d)',
          table,
          table
        );
        await ip.clearRulesByTable(table);
      }
      return;
    }

    // create a new routing rule for each relevant subnet
    for (const subnet of subnets) {
      const matches = await ip.getRulesByProperties(
        this.ruleLookup(subnet),
        table
      );

      if (matches.length == 0) {
        logger.info('creating routing rule for subnet: %s', subnet);
        await ip.exec(['rule', 'add', 'from', subnet, ...this.ruleArgs]);
      }

      if (matches.length == 1) {
        logger.verbose('routing rule already exists for subnet: %s', subnet);
      }

      if (matches.length > 1) {
        // leave the lowest numbered match intact
        for (let i = matches.length - 1; i > 0; i--) {
          logger.warn('removing duplicate rule:', matches[i]);
          await ip.deleteRule(matches[i]);
        }
      }
    }

    // remove any rules which do NOT match
    const lookups = subnets.map(subnet => this.ruleLookup(subnet));
    for (const rule of rules) {
      if (!rule.priority) {
        continue;
      }

      // TODO: make this work with ipv6
      // fill in the missing srclen when it is /32
      rule.srclen = rule.srclen || 32;

      const match = lookups.some(lookup => {
        for (const property in lookup) {
          if (String(lookup[property]) != String(rule[property])) {
            return false;
          }
        }
        return true;
      });

      if (!match) {
        logger.warn('removing imposter rule:', rule);
        await ip.deleteRule(rule);
      }
    }
  }

  /**
   * remove all rules referencing the table and flush it
   */
  async clear() {
    this.logger.info(`clearing rules associated with table: ${this.table}`);
    await this.ip.clearRulesByTable(this.table);

    this.logger.info(`flushing route table: ${this.table}`);
    await this.ip.flushTable(this.table);
  }
}

module.exports.RouteTable = RouteTable;
