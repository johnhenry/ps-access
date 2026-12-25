# ps-access for Nix, from a checkout of this repository:
#
#   pkgs.callPackage ./examples/nixos/package.nix { }
{ lib, buildNpmPackage, importNpmLock, libusb1, udev }:
let
  src = lib.cleanSource ../..;
in
buildNpmPackage {
  pname = "ps-access";
  version = (lib.importJSON (src + "/package.json")).version;
  inherit src;
  npmDeps = importNpmLock { npmRoot = src; };
  npmConfigHook = importNpmLock.npmConfigHook;
  # node-hid comes with a prebuilt binary that loads these at run time.
  makeWrapperArgs = [ "--prefix" "LD_LIBRARY_PATH" ":" (lib.makeLibraryPath [ libusb1 udev ]) ];
  dontNpmBuild = true; # `npm run build` makes the website, not the CLI
  # Every write is backed up to captures/ next to cli.mjs, which is read-only in the store.
  postInstall = ''
    ln -s /var/lib/ps-access $out/lib/node_modules/ps-access/captures
  '';
  meta.mainProgram = "ps-access";
}
