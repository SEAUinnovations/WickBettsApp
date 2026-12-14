// @metaplex-foundation/mpl-core (used by the ASHHEADS mint tests) imports
// "@noble/hashes/sha3", which @noble/hashes v2 removed. The PostQ transport
// depends on v2 directly, and pnpm would hand that v2 to mpl-core's peer.
// Give mpl-core its own v1 instead.
module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === "@metaplex-foundation/mpl-core") {
        if (pkg.peerDependencies) delete pkg.peerDependencies["@noble/hashes"];
        pkg.dependencies = { ...(pkg.dependencies || {}), "@noble/hashes": "^1.8.0" };
      }
      return pkg;
    },
  },
};
