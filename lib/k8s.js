const _ = require('lodash');
const k8s = require('@kubernetes/client-node');
const { LRUCache } = require('lru-cache');
const { fetch } = require('undici');

const REQUEST_TIMEOUT = 30 * 1000;
const FAILURE_CACHE_TIME = 5 * 60 * 1000; // 5 minutes
const SUCCESS_CACHE_TIME = 1 * 60 * 60 * 1000; // 1 hour

/**
 * release the connection pool of a per-request dispatcher
 */
function closeDispatcher(dispatcher) {
  if (dispatcher) {
    dispatcher.destroy().catch(() => {});
  }
}

class KubeConfig extends k8s.KubeConfig {
  constructor() {
    super(...arguments);
    this.discoveryCache = new LRUCache({
      ttl: SUCCESS_CACHE_TIME,
      ttlAutopurge: true
    });
  }

  /**
   * get all items of a particular resoure/list
   *
   * @param {*} endpoint
   * @param {*} payload
   * @returns
   */
  async getAll(endpoint, payload = {}) {
    const items = [];
    let res;
    let c;
    do {
      c = _.get(res, 'body.metadata.continue');
      if (c) {
        payload['continue'] = c;
      }
      res = await this.makeHttpRestRequest(endpoint, 'GET', payload);
      if (res.statusCode != 200) {
        throw new Error(
          `failed to list ${endpoint}: ${res.statusCode} ${JSON.stringify(
            res.body
          )}`
        );
      }
      items.push(...res.body.items);
    } while (res.body.metadata.continue);

    return items;
  }

  // https://github.com/kubernetes-client/python/blob/master/kubernetes/docs/V1LabelSelector.md
  async assertLabelSelector(apiObj, labelSelector) {
    // An empty label selector matches all objects. A null label selector matches no objects.
    if (labelSelector === null) {
      return false;
    }

    let objLabels;
    objLabels = apiObj.metadata.labels || {};

    //objLabels = {};
    if (labelSelector.matchLabels) {
      for (const property in labelSelector.matchLabels) {
        //console.log(
        //  `comparing ${objLabels[property]} == ${labelSelector.matchLabels[property]}`
        //);
        if (objLabels[property] != labelSelector.matchLabels[property]) {
          return false;
        }
      }
    }

    //objLabels = {};
    if (labelSelector.matchExpressions) {
      let i = 0;
      do {
        let matchExpression = labelSelector.matchExpressions[i];
        if (matchExpression.key) {
          if (matchExpression.operator) {
            switch (matchExpression.operator) {
              case 'In':
                if (
                  !matchExpression.values.includes(
                    objLabels[matchExpression.key]
                  )
                ) {
                  return false;
                }
                break;
              case 'NotIn':
                if (
                  matchExpression.values.includes(
                    objLabels[matchExpression.key]
                  )
                ) {
                  return false;
                }
                break;
              case 'Exists':
                if (!Object.keys(objLabels).includes(matchExpression.key)) {
                  return false;
                }
                break;
              case 'DoesNotExist':
                if (Object.keys(objLabels).includes(matchExpression.key)) {
                  return false;
                }
                break;
              default:
                throw new Error(`unkown operator ${matchExpression.operator}`);
            }
          }
        }
        i++;
      } while (i < labelSelector.matchExpressions.length);
    }

    return true;
  }

  /**
   * fetch a path from the k8s api with the credentials/TLS settings of the
   * current context applied
   *
   * the caller owns the returned dispatcher and must close it once the
   * response has been consumed
   *
   * @param {string|URL} url absolute url or path relative to the server
   * @param {object} init fetch options (method, headers, body, signal)
   * @returns {Promise<{response: Response, dispatcher: object}>}
   */
  async fetch(url, init = {}) {
    if (!(url instanceof URL)) {
      url = new URL(`${this.getCurrentCluster().server}${url}`);
    }

    const ctx = new k8s.RequestContext(url.toString(), init.method || 'GET');
    await this.applySecurityAuthentication(ctx);
    const dispatcher = ctx.getDispatcher();

    try {
      const response = await fetch(url, {
        ...init,
        headers: Object.assign(
          { 'User-Agent': 'metallb-node-route-agent' },
          ctx.getHeaders(),
          init.headers
        ),
        dispatcher
      });
      return { response, dispatcher };
    } catch (e) {
      closeDispatcher(dispatcher);
      // undici reports network failures as 'fetch failed' with the useful
      // details (ECONNREFUSED etc) on the cause, surface them
      if (e && !e.code && e.cause && e.cause.code) {
        e.code = e.cause.code;
        e.message = `${e.message}: ${e.cause.message || e.cause.code}`;
      }
      throw e;
    }
  }

  /**
   *
   * Make an HTTP request to the k8s api
   *
   * @param {*} endpoint
   * @param {*} method
   * @param {*} payload query params for GET, json body otherwise
   * @returns {Promise<{statusCode: number, headers: object, body: *}>}
   */
  async makeHttpRestRequest(endpoint, method, payload) {
    method = (method || 'GET').toUpperCase();

    const url = new URL(`${this.getCurrentCluster().server}${endpoint}`);
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    };

    /**
     * https://github.com/kubernetes/community/blob/master/contributors/devel/api-conventions.md#patch-operations
     * https://github.com/kubernetes/community/blob/master/contributors/devel/strategic-merge-patch.md
     */
    switch (method) {
      case 'PATCH-JSON':
        headers['Content-Type'] = 'application/json-patch+json';
        method = 'PATCH';
        break;
      case 'PATCH-STRATEGIC-MERGE':
        headers['Content-Type'] = 'application/strategic-merge-patch+json';
        method = 'PATCH';
        break;
      case 'PATCH':
      case 'PATCH-MERGE':
        headers['Content-Type'] = 'application/merge-patch+json';
        method = 'PATCH';
        break;
    }

    let body;
    if (method == 'GET') {
      for (const [key, val] of Object.entries(payload || {})) {
        if (val !== undefined && val !== null) {
          url.searchParams.set(key, String(val));
        }
      }
    } else if (payload !== undefined) {
      body = JSON.stringify(payload);
    }

    const { response, dispatcher } = await this.fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });

    try {
      const text = await response.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // not json, leave as text
      }

      return {
        statusCode: response.status,
        headers: Object.fromEntries(response.headers),
        body: parsed
      };
    } finally {
      closeDispatcher(dispatcher);
    }
  }

  async getAPIGroups() {
    let res;
    let cacheKey = '__APIGroups';
    res = this.discoveryCache.get(cacheKey);
    if (res === undefined) {
      res = await this.makeHttpRestRequest('/apis');

      if (res.statusCode == 200) {
        res = res.body;
        this.discoveryCache.set(cacheKey, res);
      } else {
        res = res.body;
        this.discoveryCache.set(cacheKey, res, { ttl: FAILURE_CACHE_TIME });
      }
    }

    return res;
  }

  async getAPIGroup(groupName) {
    const groups = await this.getAPIGroups();

    for (const group of groups.groups) {
      if (group.name == groupName) {
        return group;
      }
    }
  }

  async getAPIResourcesByGroup(groupName) {
    const group = await this.getAPIGroup(groupName);
    let res;

    const resources_obj = {};
    const resources_arr = [];

    for (const version of group.versions) {
      res = await this.makeHttpRestRequest(`/apis/${version.groupVersion}`);
      for (const resource of res.body.resources) {
        if (!(resource.name in resources_obj)) {
          resources_obj[resource.name] = resource;
          resources_obj[resource.name].groupVersion = res.body.groupVersion;
        }
      }
    }

    for (const resource in resources_obj) {
      resources_arr.push(resources_obj[resource]);
    }

    return resources_arr;
  }

  /**
   * find resources of an api group, throwing when the group or any of the
   * resources is not available
   *
   * @param {string} groupName
   * @param {string[]} resourceNames
   * @param {function} message (resourceName) => error message
   * @returns {Array} resources in the order of resourceNames
   */
  async requireAPIResources(groupName, resourceNames, message) {
    const group = await this.getAPIGroup(groupName);
    const resources = group ? await this.getAPIResourcesByGroup(groupName) : [];

    return resourceNames.map(resourceName => {
      const resource = resources.find(r => {
        return r.name == resourceName;
      });
      if (!resource) {
        throw new Error(message(resourceName));
      }
      return resource;
    });
  }
}

module.exports.KubeConfig = KubeConfig;
