const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function harness(files = []) {
  const storage = new Map(),
    elements = new Map(),
    timers = new Map(),
    messages = [],
    events = [];
  let timerId = 0;
  const element = (id) => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, {
        id,
        value: '',
        textContent: '',
        innerHTML: '',
        disabled: false,
        style: {},
        dataset: {},
        children: [],
        classList: {
          add: (...xs) => xs.forEach((x) => classes.add(x)),
          remove: (...xs) => xs.forEach((x) => classes.delete(x)),
          contains: (x) => classes.has(x),
          toggle: (x, force) => {
            const add = force ?? !classes.has(x);
            add ? classes.add(x) : classes.delete(x);
            return add;
          },
        },
        replaceChildren() {
          this.children = [];
        },
        appendChild(c) {
          this.children.push(c);
        },
        addEventListener() {},
        focus() {},
      });
    }
    return elements.get(id);
  };
  class Socket {
    static OPEN = 1;
    static CONNECTING = 0;
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      Socket.instances.push(this);
    }
    send(data) {
      messages.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
  }
  const context = {
    console: { info() {}, warn() {}, error() {}, debug() {} },
    URLSearchParams,
    URL,
    WebSocket: Socket,
    location: {
      protocol: 'http:',
      host: 'localhost:8000',
      origin: 'http://localhost:8000',
      pathname: '/',
      search: '',
      hash: '',
      reload() {},
    },
    document: {
      getElementById: element,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => element(`generated-${elements.size}`),
    },
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
    setTimeout: (fn, delay) => {
      timers.set(++timerId, { fn, delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, delay) => {
      timers.set(++timerId, { fn, delay, interval: true });
      return timerId;
    },
    clearInterval: (id) => timers.delete(id),
    requestAnimationFrame() {},
    fetch: async () => {
      throw Error('offline');
    },
    showScene: (name) => events.push(['scene', name]),
    showUI() {},
    showToast: (...args) => events.push(['toast', ...args]),
    WS: { connect() {}, disconnect() {}, reconnect() {}, send() {} },
    saveMatchState() {},
    renderMatchScene() {},
    refreshSetScore() {},
    buildSetArrowRow() {},
    refreshSetArrowCells() {},
    _showOppSetArrows() {},
    _oppIndicatorHide() {},
    _setNumpadDisabled: (value) => events.push(['disabled', value]),
    _setStatus: (msg) => events.push(['status', msg]),
    botShadowFinalize: () => [9],
    _showOpponentArrowIndicator() {},
    completeMatch: (...args) => events.push(['complete', ...args]),
  };
  context.window = {
    location: context.location,
    history: { state: null, pushState() {}, replaceState() {}, back() {} },
    addEventListener() {},
    confirm: () => true,
  };
  vm.createContext(context);
  const load = (file) =>
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'),
      context,
      { filename: file },
    );
  load('core/state.js');
  load('core/event-bus.js');
  load('core/utils.js');
  for (const file of files) load(file);
  const state = vm.runInContext('STATE', context),
    bus = vm.runInContext('EventBus', context),
    types = vm.runInContext('EVENT_TYPES', context);
  const match = (id = 'one', scoring = 'sets') => {
    const m = {
      id,
      challengeId: 'challenge-' + id,
      scoring,
      arrowCount: 3,
      myName: 'Me',
      oppName: 'Opponent',
      setMyScore: 0,
      setOppScore: 0,
      currentSet: 1,
      arrowValues: [],
      setArrowValues: [],
      complete: false,
    };
    state.activeMatches[id] = m;
    state.currentMatchId = id;
    state.currentScene = 'challenge';
    return m;
  };
  return {
    context,
    state,
    bus,
    types,
    match,
    storage,
    events,
    elements,
    element,
    timers,
    Socket,
    run: (code) => vm.runInContext(code, context),
  };
}
module.exports = { harness };
