import fs from 'node:fs';
import vm from 'node:vm';

const urlOf = (request, base) => new URL(typeof request === 'string' ? request : request.url ?? request.href, base).href;

class SimulatedCache {
  constructor(browser) {
    this.browser = browser;
    this.entries = new Map();
  }

  async put(request, response) {
    this.entries.set(urlOf(request, this.browser.base), { status: response.status, body: await response.text() });
  }

  async match(request) {
    const entry = this.entries.get(urlOf(request, this.browser.base));
    return entry && new Response(entry.body, { status: entry.status });
  }

  async addAll(requests) {
    const responses = await Promise.all(requests.map((request) => this.browser.fetch(request)));
    if (responses.some((response) => !response.ok)) throw new TypeError('addAll failed');
    await Promise.all(requests.map((request, index) => this.put(request, responses[index])));
  }
}

export class SimulatedBrowser {
  constructor(base, server) {
    this.base = base;
    this.server = server;
    this.online = true;
    this.cacheStorage = new Map();
    this.listeners = {};
    this.caches = {
      open: async (name) => {
        if (!this.cacheStorage.has(name)) this.cacheStorage.set(name, new SimulatedCache(this));
        return this.cacheStorage.get(name);
      },
      keys: async () => [...this.cacheStorage.keys()],
      delete: async (name) => this.cacheStorage.delete(name),
      match: async (request) => {
        for (const cache of this.cacheStorage.values()) {
          const response = await cache.match(request);
          if (response) return response;
        }
        return undefined;
      }
    };
    this.fetch = async (request) => {
      if (!this.online) throw new TypeError('Failed to fetch');
      const { pathname } = new URL(urlOf(request, this.base));
      const answer = this.server[pathname];
      if (answer === undefined) return new Response('missing', { status: 404 });
      return typeof answer === 'string' ? new Response(answer) : new Response(answer.body, { status: answer.status });
    };
  }

  async seedCache(name, files) {
    const cache = await this.caches.open(name);
    for (const [path, body] of Object.entries(files)) await cache.put(path, new Response(body));
  }

  async dispatch(type, properties = {}) {
    const pending = [];
    let answer;
    const event = {
      ...properties,
      waitUntil: (promise) => pending.push(promise),
      respondWith: (promise) => { answer = promise; }
    };
    this.listeners[type](event);
    const response = await answer;
    for (let index = 0; index < pending.length; index++) await pending[index];
    return { handled: answer !== undefined, response };
  }

  async installWorker(scriptPath) {
    const listeners = {};
    const self = {
      location: new URL('sw.js', this.base),
      registration: { scope: this.base },
      clients: { claim: async () => undefined },
      skipWaiting: async () => undefined,
      addEventListener: (type, listener) => { listeners[type] = listener; }
    };
    vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), {
      self, caches: this.caches, fetch: this.fetch, Request, Response, URL
    });
    this.listeners = listeners;
    await this.dispatch('install');
    await this.dispatch('activate');
  }

  async visit(path, { method = 'GET' } = {}) {
    const request = new Request(new URL(path, this.base), { method });
    const { handled, response } = await this.dispatch('fetch', { request });
    return (handled ? response : await this.fetch(request)).text();
  }
}
