{
  lib,
  buildNpmPackage,
  makeWrapper,
  nodejs,
  python3,
}:

buildNpmPackage {
  pname = "jackettio";
  version = (lib.importJSON ../package.json).version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../package-lock.json
      ../src
      ../LICENSE
      ../README.md
    ];
  };

  npmDepsHash = "sha256-dU1jGhfAAY0XOKlg9/lvfmF1H1D4oUuVdJ8zjqZ84Sg=";

  inherit nodejs;

  nativeBuildInputs = [
    makeWrapper
    python3
  ];

  # sqlite3 otherwise tries to download a prebuilt binary, which the sandbox blocks.
  npmFlags = [ "--build-from-source" ];

  dontNpmBuild = true;

  # The app reads package.json and its template relative to the working directory.
  postInstall = ''
    makeWrapper ${lib.getExe nodejs} $out/bin/jackettio \
      --add-flags $out/lib/node_modules/jackettio/src/index.js \
      --chdir $out/lib/node_modules/jackettio
  '';

  meta = {
    description = "Stremio addon that resolves streams using Jackett and Debrid";
    homepage = "https://github.com/arvida42/jackettio";
    license = lib.licenses.asl20;
    mainProgram = "jackettio";
    platforms = lib.platforms.unix;
  };
}
