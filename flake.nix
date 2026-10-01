{
  description = "Selfhosted Stremio addon that resolves streams using Jackett and Debrid";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-darwin"
        "x86_64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: nixpkgs.legacyPackages.${system};
    in
    {
      packages = forAllSystems (system: rec {
        jackettio = (pkgsFor system).callPackage ./nix/package.nix { };
        default = jackettio;
      });

      overlays.default = final: _prev: {
        jackettio = final.callPackage ./nix/package.nix { };
      };

      nixosModules.jackettio = ./nix/module.nix;
      nixosModules.default = self.nixosModules.jackettio;

      devShells = forAllSystems (system: {
        default = (pkgsFor system).mkShell {
          packages = [ (pkgsFor system).nodejs ];
        };
      });

      formatter = forAllSystems (system: (pkgsFor system).nixfmt-tree);
    };
}
