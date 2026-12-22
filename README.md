![Image](https://img.shields.io/docker/pulls/travisghansen/metallb-node-route-agent.svg)
![Image](https://img.shields.io/github/actions/workflow/status/travisghansen/metallb-node-route-agent/main.yml?branch=master&style=flat-square)

# metallb-node-route-agent

The purpose of this project is to create routes on the nodes to ensure outbound
`LoadBalancer` traffic uses the `metallb` bgp peers on the return path (ie:
avoid possible asymmetric routing scenarios).

To achieve this goal the agent creates/manages a specific routing table and
directs all traffic from relevant `LoadBalancer` IPs to route through the
configured `metallb` `peers`.

`metallb` must be configured using `CRDs` (`BGPPeer`, `IPAddressPool`,
`BGPAdvertisement`), the legacy `configmap` based configuration is not
supported.

It is assumed this application will entirely manage the `TABLE_NAME` routing
table along with all rules referencing the table. In other words, any manually
created `rules` or `routes` in the table will be considered 'imposters' and
removed.

# configuration

The container should run in the `host` networking namespace. Additionally you
must mount `/etc/iproute2` from the host into the same location in the
container.

Additionally if you have multiple paths (bgp peers) you likely want to ensure
your nodes have the sysctl `net.ipv4.fib_multipath_use_neigh` set to `1`.

The agent exits if the k8s api denies access (`401`/`403`) to any resource it
watches, ie: missing or incorrect RBAC. Other api errors are retried with
backoff.

If you would like to remain peered to the `BGPPeer` but prefer _not_ to have a
specific `BGPPeer` included in the routing table you can add the label:
`metallb-nra/enabled: "false"` to the `BGPPeer`. This can be temporary,
permanent, or dynamic based on some external health checks etc.

## env vars

- `MAX_RECONCILE_WAIT` - a timer is setup on this interval (ms) to reconcile
  - default: 60s
  - minimum value is 1s
  - `0` disables the feature
- `TABLE_WEIGHT` - weight of the routing table to manage
  - default: `20`
- `PEER_WEIGHT` - weight of each peer added to the routing table
  - default: 100
  - all peers have the same weight currently so not super helpful to modify
- `RULE_PRIORITY` - the priority to give to the managed rules
  - default: 20
- `RULE_FWMARK` - the fwmark to give to the managed rules (show be provided in
  hex format exactly as the `ip` output shows)
  - default: unset
- `DESTINATION` - the `dst` network of the route
  - default: `default`
- `PRE_RECONCILE_SCRIPT_PATH` - path to script (must be marked executable) to
  run _before_ the reonciliation happens
- `POST_RECONCILE_SCRIPT_PATH` - path to script (must be marked executable) to
  run _after_ the reonciliation happens
- `METALLB_NAMESPACE` - namespace where `metallb` is running
  - default: `""`
  - will fallback to the value in
    `/var/run/secrets/kubernetes.io/serviceaccount/namespace` if possible
  - will use `metallb-system` as a last resort
- `LOG_LEVEL` - `error|warn|info|verbose|debug|silly`
  - default: `info`
- `CLEANANDEXIT` - if equals `1` then all rules/tables will be deleted and the
  process will exit
- `ONESHOT` - if equals `1` then then reconciliation will complete once and the
  process will exit (useful as a cronjob for example)
- `FRRK8S_SESSION_HEALTH` - if equals `1` then nexthops whose BGP sessions are
  down are removed from the routing table (see below)
  - default: unset (disabled)
- `FRRK8S_SESSION_HEALTH_HOLDDOWN` - time (ms) a removed nexthop must be healthy
  before it is restored
  - default: 30s

## bgp session health (frr-k8s)

When `metallb` runs in `frr-k8s` mode the BGP (and BFD) status of each session
is published as `BGPSessionState` (`frrk8s.metallb.io`) resources. With
`FRRK8S_SESSION_HEALTH=1` the agent watches the states for its node and removes
nexthops whose sessions are down. BFD is covered implicitly: when BFD is active
for a neighbor FRR tears down the BGP session as soon as BFD fails.

If the feature is enabled but the `BGPSessionState` resource does not exist the
agent exits with an error at startup.

Otherwise the logic is designed to fail open, every rule biases toward keeping
a nexthop:

- a peer is only acted upon after its session has been seen `Established` by
  the agent, sessions which have never come up are ignored entirely
- missing or unknown session state is treated as healthy
- if every nexthop appears down all of them are kept
- a removed nexthop must be healthy for `FRRK8S_SESSION_HEALTH_HOLDDOWN` before
  it is restored

When multiple `BGPPeer`s share a nexthop via the `metallb-nra/address` label
(ie: a VIP shared by several routers) the nexthop is only removed when _all_
of the peers behind it are down. To exclude a `BGPPeer` from health checks
entirely (it is always treated as healthy) add the label
`metallb-nra/session-health: "false"`.

The `BGPSessionState` resources must be in the `metallb` namespace (the
default when `frr-k8s` is deployed by `metallb`) and the agent requires
`get/list/watch` permissions on them.

Note that `frr-k8s` only refreshes `BGPSessionState` on its poll interval
(`--poll-interval` on the `frr-status` container, default `2m`) or when the FRR
configuration is reloaded. That interval bounds how quickly a failed session is
acted upon. The status is only written when it changes so lowering the interval
(ie: `5s`) adds no load to the api server, only local `vtysh` calls.

### alternative: netlink

A possible alternative (or complementary) source of health data is to inspect
the node directly via netlink rather than relying on `frr-k8s`. The agent runs
in the `host` networking namespace, as does FRR, so it can see:

- the TCP sockets of the BGP sessions (`sock_diag`, ie: `ss -tn '( dport = :179
or sport = :179 )'`), a peer without an `ESTABLISHED` socket is not up
- the kernel neighbor (ARP/NDP) entry of each peer (`ip neigh`), `FAILED` /
  `INCOMPLETE` indicates the peer is unreachable at layer 2
- link state of the interface used to reach each peer

This could be polled sub-second at no api server cost, works with any
`metallb` mode (not only `frr-k8s`), and does not depend on the `frr-status`
poll interval. However it only approximates session health: a TCP socket can be
`ESTABLISHED` while BGP is not (ie: `OpenSent`), a silently dead peer keeps its
socket until the BGP hold timer expires, and BFD state is not visible this way
at all. The same fail open rules above would apply.

# CNI

## cilium

This project 'just works' with cilium if using hte kube-proxy replacement feature.

## calico

If using with calico you must run `kube-proxy` in `ipvs` mode. In addition it
will likely require very special firewall rules to ensure proper traffic flows.

Without the rules etc below undesirable traffic flows will occur and
functionality will likely break. Namely Pod (both CNI and HostNetwork) traffic
may end up routing to BGP Peers instead of staying local to the cluster.

```
# 0x14 = 20 in decimal, you may use whatever value you wish however
# mark *connections* coming from the 'outside' world
#
# Should be *before* KUBE-SERVICES
# 1      625 37918 cali-PREROUTING  all  --  any    any     anywhere             anywhere             /* cali:6gwbT8clXdHdC1b1 */
# 2        1    60 CONNMARK   all  --  any    any     anywhere             anywhere             match-set KUBE-LOAD-BALANCER dst,dst ! match-set cali40masq-ipam-pools src CONNMARK set 0x14
# 3     537K   47M KUBE-SERVICES  all  --  any    any     anywhere             anywhere             /* kubernetes service portals */
#
iptables -t nat -I PREROUTING \
  -m set   --match-set KUBE-LOAD-BALANCER dst,dst \
  -m set ! --match-set cali40masq-ipam-pools src \
  -j CONNMARK --set-mark 0x14

# copy *connection* mark to *packet* mark *before* POSTROUTING/SNAT takes place
iptables -t mangle -I FORWARD -m connmark --mark 0x14 -j CONNMARK --restore-mark

# ensure proper env vars for metallb-nra
RULE_FWMARK=0x14
```

# development

Requires node `>=22.19.0` (the image uses node 24).

```
npm install
npm run eslint
sudo -E NODE_NAME=<node> METALLB_NAMESPACE=<ns> MAX_RECONCILE_WAIT=5000 node agent.js
sudo -E CLEANANDEXIT=1 node agent.js

docker build --pull -t foobar .
docker run --rm -ti --net=host -v /etc/iproute2:/etc/iproute2 foobar bash

# create table
# test table exists
# exit 0   = exists
# exit 2   = exists, no entries
# exit 255 = not exists
ip route show table metallb-nra
echo 20 metallb-nra >> /etc/iproute2/rt_tables


# upsert routes to the table
# network parsing/calculation needed in this step
ip route replace default via 172.28.4.130 table metallb-nra

# note that linux does a hash-based/tuple algorithm
# https://serverfault.com/questions/696675/multipath-routing-in-post-3-6-kernels
# https://docs.kernel.org/networking/nexthop-group-resilient.html
ip route replace default table metallb-nra \
    nexthop via 172.28.4.130 weight 1 \
    nexthop via 172.28.4.131 weight 1

# add rule(s)
# test if the rule is already present? do not create duplicates
# ip rule show
ip rule add from 172.28.42.0/24 lookup metallb-nra
...

ip rule add from <service network> lookup metallb-nra
ip route add default via <frr ip> table metallb-nra


# review entries
ip -d rule show table metallb-nra
ip -d route show table metallb-nra

# remove rules
while ip rule delete from 0/0 to 0/0 table metallb-nra 2>/dev/null; do true; done


ip route flush cache
```

# TODO

- introduce a one-shot execution style to set/wipe state
- use `ip -batch` for operations?
- use `nexthop groups`?
- use a proper `netlink` library to manage the rules
  - https://github.com/vishvananda/netlink
  - https://github.com/hariguchi/iproute
  - https://www.npmjs.com/package/netlink
  - https://www.npmjs.com/package/node-netlink
  - https://github.com/k13-engineering/node-rtnetlink

# links

- https://serverfault.com/questions/696675/multipath-routing-in-post-3-6-kernels
- https://docs.kernel.org/networking/nexthop-group-resilient.html
- http://manpages.ubuntu.com/manpages/trusty/man8/ip-route.8.html
- https://manpages.ubuntu.com/manpages/trusty/man8/ip-rule.8.html
