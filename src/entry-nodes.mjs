// Known public entry points of the SilkBroad network. Optional and replaceable: anyone can run one
// (deploy/k3s), and `serve --gossip-peer entry` gossips with every one listed here (#241).
export const ENTRY_NODES = Object.freeze([
  Object.freeze({
    id: '0GTR36M7UErkTwI6uVlFoHV1M6v8KfudwqKc23axdAU',
    route: '/dns4/p2p.silkbroad.com/tcp/443/wss/p2p/12D3KooWPqr8p617RWDHHdNayCRsNgtbPEmvKfn7zGdTNgRQFnya',
    origin: 'https://node.silkbroad.com',
  }),
]);
