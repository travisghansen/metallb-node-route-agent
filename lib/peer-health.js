const ESTABLISHED = 'Established';

/**
 * Tracks frr-k8s BGPSessionState data for the local node and decides which
 * nexthops should be (temporarily) removed from the routing table.
 *
 * Designed to fail open, every rule biases toward keeping a nexthop:
 *  - a peer is only considered down once it has been seen Established (armed)
 *    by this process, sessions that never came up are ignored entirely
 *  - missing/unknown session state counts as healthy
 *  - a nexthop (which may be a VIP shared by several peers via the
 *    metallb-nra/address label) is only removed when *every* peer behind it
 *    is armed and down
 *  - peers labeled metallb-nra/session-health: "false" always count as healthy
 *  - the last remaining nexthop(s) are never removed
 *  - a removed nexthop must be healthy for holdDown ms before it is restored
 *
 * NOTE: frr-k8s only refreshes BGPSessionState on its poll interval (frr-status
 * --poll-interval, default 2m) or when the FRR config is reloaded, that
 * interval effectively bounds how quickly a failure is acted upon.
 */
class PeerSessionHealth {
  constructor(options = {}) {
    this.logger = options.logger;
    this.holdDown = options.holdDown || 30 * 1000;

    // peer ip -> { bgpStatus, bfdStatus }
    this.sessions = new Map();
    // peer ips seen Established by this process
    this.armed = new Set();
    // nexthops currently removed from the routing table
    this.removed = new Set();
    // removed nexthop -> timestamp it was first seen healthy again
    this.healthySince = new Map();
    // true while every nexthop is down and all are being kept
    this.failOpen = false;
  }

  /**
   * only the default vrf is relevant to the routing table being managed
   */
  _peerOf(obj) {
    const status = (obj && obj.status) || {};
    const labels = (obj && obj.metadata && obj.metadata.labels) || {};
    const vrf = status.vrf || labels['frrk8s.metallb.io/vrf'] || '';
    if (vrf) {
      return null;
    }
    return status.peer || labels['frrk8s.metallb.io/peer'] || null;
  }

  /**
   * replace all known session state (ie: after a (re)list)
   *
   * @returns boolean true if anything changed
   */
  sync(items) {
    const before = JSON.stringify([...this.sessions]);
    const seen = new Set();
    for (const item of items) {
      const peer = this._peerOf(item);
      if (peer) {
        seen.add(peer);
        this._set(peer, item);
      }
    }
    for (const peer of [...this.sessions.keys()]) {
      if (!seen.has(peer)) {
        this._delete(peer);
      }
    }
    return before != JSON.stringify([...this.sessions]);
  }

  /**
   * apply a single watch event
   *
   * @returns boolean true if anything changed
   */
  update(type, obj) {
    const peer = this._peerOf(obj);
    if (!peer) {
      return false;
    }

    const before = JSON.stringify(this.sessions.get(peer));
    if (type == 'DELETED') {
      this._delete(peer);
    } else {
      this._set(peer, obj);
    }

    if (before == JSON.stringify(this.sessions.get(peer))) {
      return false;
    }

    // status is empty when frr-k8s (re)creates the object
    const status = (obj && obj.status) || {};
    this.logger.info(
      `bgp session ${peer} ${String(type).toLowerCase()}: bgp=${
        status.bgpStatus || 'unknown'
      } bfd=${status.bfdStatus || 'unknown'}`
    );
    return true;
  }

  _set(peer, obj) {
    const status = obj.status || {};
    this.sessions.set(peer, {
      bgpStatus: status.bgpStatus,
      bfdStatus: status.bfdStatus
    });
    if (status.bgpStatus == ESTABLISHED && !this.armed.has(peer)) {
      this.armed.add(peer);
      this.logger.info(`peer ${peer} session established, health check armed`);
    }
  }

  _delete(peer) {
    // the state is recreated when the frr-k8s pod restarts, require the
    // session to establish again before acting on it
    this.sessions.delete(peer);
    if (this.armed.delete(peer)) {
      this.logger.info(
        `peer ${peer} session state removed, health check disarmed`
      );
    }
  }

  /**
   * @returns boolean true if the peer session is known to be down
   */
  _peerDown(peer) {
    if (!this.armed.has(peer)) {
      return false;
    }
    const session = this.sessions.get(peer);
    if (!session) {
      return false;
    }
    return session.bgpStatus != ESTABLISHED;
  }

  /**
   * @param {*} nexthops array of nexthop ips
   * @param {*} sources { "<nexthop>": [{ address: "<peer ip>", healthCheck: true }] }
   * @returns {*} { nexthops: [], recheckIn: ms|null }
   */
  filter(nexthops, sources = {}, now = Date.now()) {
    const down = [];
    const usable = [];
    let recheckIn = null;

    for (const nexthop of nexthops) {
      const peers = sources[nexthop] || [
        { address: nexthop, healthCheck: true }
      ];
      // a single healthy, unknown, or excluded peer keeps the nexthop
      const isDown =
        peers.length > 0 &&
        peers.every(peer => peer.healthCheck && this._peerDown(peer.address));

      if (isDown) {
        this.healthySince.delete(nexthop);
        down.push(nexthop);
        continue;
      }

      if (this.removed.has(nexthop)) {
        if (!this.healthySince.has(nexthop)) {
          this.healthySince.set(nexthop, now);
        }
        const remaining = this.healthySince.get(nexthop) + this.holdDown - now;
        if (remaining > 0) {
          recheckIn =
            recheckIn === null ? remaining : Math.min(recheckIn, remaining);
          continue;
        }
        this.removed.delete(nexthop);
        this.healthySince.delete(nexthop);
        this.logger.info(
          `restoring nexthop ${nexthop}, peer session recovered`
        );
      }

      usable.push(nexthop);
    }

    // forget nexthops that are no longer configured
    for (const nexthop of [...this.removed]) {
      if (!nexthops.includes(nexthop)) {
        this.removed.delete(nexthop);
        this.healthySince.delete(nexthop);
      }
    }

    // never remove every nexthop, nothing is changed (or logged as removed)
    if (usable.length == 0 && nexthops.length > 0) {
      if (!this.failOpen) {
        this.failOpen = true;
        this.logger.warn(
          `all nexthops (${nexthops.join(
            ', '
          )}) appear down or recovering, keeping all of them`
        );
      }
      return { nexthops: [...nexthops], recheckIn };
    }
    if (this.failOpen) {
      this.failOpen = false;
      this.logger.info('at least one nexthop is healthy again');
    }

    for (const nexthop of down) {
      if (!this.removed.has(nexthop)) {
        this.removed.add(nexthop);
        const peers = sources[nexthop] || [{ address: nexthop }];
        this.logger.warn(
          `removing nexthop ${nexthop}, all peer sessions down (${peers
            .map(peer => peer.address)
            .join(', ')})`
        );
      }
    }

    return { nexthops: usable, recheckIn };
  }
}

module.exports.PeerSessionHealth = PeerSessionHealth;
