# v0.6.0

Released 2026-12-22

- image: base updated to node 24 (`krypton`), node 20 is end-of-life
- image: `linux/arm/v7` and `linux/s390x` images are no longer published, the
  node 24 base image is only available for `amd64`, `arm64` and `ppc64le`
- image: `kubectl` updated to `v1.38.0`, and is now the correct binary for the
  image architecture (previously every arch shipped the `amd64` binary); the
  download is verified against its published sha256
- requires node `>=22.19.0` when running outside the image
- dependencies: `@kubernetes/client-node` updated to `2.x`; the deprecated
  `request` library (and with it every reported `npm audit` vulnerability) has
  been removed, all api calls now use `undici`; unused `node-fetch`,
  `query-string`, `uri-js` and `ip-address` removed
- internal: dev tooling updated to eslint 10 (flat config) and prettier 3; ci
  actions updated

# chart 0.4.6

Released 2026-12-17

- new values: `updateStrategy`, `revisionHistoryLimit`, `minReadySeconds`,
  `terminationGracePeriodSeconds`, `dnsPolicy`, `podLabels`, `extraVolumes` and
  `extraVolumeMounts` (all unset by default, rendered output is unchanged)

# v0.5.1

Released 2026-12-16

- fix `undefined` peer/status in session health logs when frr-k8s (re)creates
  `BGPSessionState` objects (ie: frr-k8s pod restarts)

# v0.5.0

Released 2026-12-16

Breaking changes:

- `metallb` must be configured using `CRDs`, support for the legacy `configmap`
  based configuration has been removed along with `METALLB_USE_CRDS`,
  `METALLB_CONFIGMAP_NAME`, `METALLB_STATIC_FILE` and `METALLB_STATIC_FILE_WAIT`
  (`METALLB_USE_CRDS` is ignored if still set)
- exit (instead of retrying forever) when the k8s api denies access (`401`/`403`)
  to any watched resource, ie: missing or incorrect RBAC
- exit at startup when the `metallb` `CRDs` are not available
- the helm chart no longer grants access to `configmaps`

Features:

- optional frr-k8s integration (`FRRK8S_SESSION_HEALTH=1`) to quickly remove
  nexthops whose BGP sessions (as reported by `BGPSessionState`) are down,
  see `README.md` for details
  - requires helm chart `0.4.4`+ for the `bgpsessionstates` RBAC
  - fails open, never removes all nexthops, hold-down before restoring
    (`FRRK8S_SESSION_HEALTH_HOLDDOWN`)
  - `metallb-nra/session-health: "false"` label excludes a `BGPPeer`
  - exits at startup if enabled but `BGPSessionState` is not available

Fixes:

- `BGPAdvertisement`s without `ipAddressPools` and `ipAddressPoolSelectors` now
  select all pools (matching `metallb` behavior), previously they selected none
- stricter validation of pool `CIDR` addresses

Internal:

- split `agent.js` into modules (`config`, `metallb`, `addresses`, `route-table`)
- removed unused `js-yaml` dependency

# v0.4.16

Released 2026-11-25

- full jitter backoff for `watch` reconnects
- honor `Retry-After` (ie: 429 from an overloaded api server) on `watch`/`list` failures

# v0.4.15

Released 2026-11-24

- prevent crash when `processMetalLBCRDData` fails (ie: 429 from an overloaded api server), retry instead
- fix crash when caching failed k8s discovery requests (`lru-cache` ttl option)
- run `node` directly in the container instead of `npm` (~60MiB less memory per pod)
- exit cleanly on `SIGTERM`/`SIGINT`

# v0.4.14

Released 2026-11-14

- better watch logic

# v0.4.13

Released 2026-05-18

- atomic update of global metallb data vars
- more robust race condition logic
- `throttle`ing `reconcile` and `processMetalLBCRDData` functions
- dead peer detection for `watch`es
- updated npm deps

# v0.4.11

Released 2025-12-08

- support setting `metallb-nra/address: "<ip>"` label on `BGPPeer` to
  arbitrarily alter route table (for example if 2 peers share a vip)

# v0.4.10

Released 2025-10-16

- support setting `metallb-nra/enabled: "false"` label on `BGPPeer` to
  arbitrarily exclude from route table
- add `ping` command to the image

# v0.4.9

Released 2025-04-09

- additional utilities in the image

# v0.4.8

Released 2025-04-05

- remove unused deps

# v0.4.7

Released 2025-04-04

- disable hard-coded node args so they can be managed via env var

# v0.4.6

Released 2023-09-06

- properly handle advertisements with no selectors/pools

# v0.4.5

Released 2023-07-22

- use `spawn` again for `ip` commands
- additional packages installed in container image

# v0.4.4

Released 2023-07-21

- proper `timeout` setting for `ip` calls

# v0.4.3

Released 2023-07-21

- use `exec` instead of `spawn`

# v0.4.2

Released 2023-07-21

- bump chart details

# v0.4.1

Released 2023-07-21

- add additional packages to container image
- support executing arbitrary pre/post scripts during reconcile (should be
  idempotent)
- bump docker base image to `hydrogen-bookworm-slim`

# v0.4.0

Released 2023-07-20

- remove management of `TABLE_NAME` in `/etc/iproute2/rt_tables`
- better management of watches to unsubscribe when appropriate
- more robust reconcile logic to prevent race conditions
- support `RULE_FWMARK`

# v0.3.2

Released 2023-07-12

- proer support for `nodeSelectors` in the CRDs (ie: limit upstream routes to
  only those applicable to the given node)
- update chart to support new rbac neccessary for node logic

# v0.3.1

Released 2023-02-10

- support crds in the chart

# v0.3.0

Released 2023-01-31

- `METALLB_USE_CRDS` to enable usage of CRDs
- various minor improvements

# v0.2.0

Released 2022-03-30

- `RULE_PRIORITY` env var
- more robust logic for rule deletion

# v0.1.0

Released 2022-03-28

- initial release
