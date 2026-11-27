/**
 * The exact kopia release this app is built and tested against.
 *
 * To upgrade: change VERSION and both SHA-256 values (from the release's checksums.txt),
 * run `npm run kopia:install && npm test`, and only roll out if all tests pass.
 */
export const KOPIA_VERSION = '0.23.1';

export const KOPIA_SHA256: Record<string, string> = {
  x64: '416d0f84a3dbb321a8b2d8f0997b1a0a6e915babe79ee76fa6e4d2bd1e1c5178',
  arm64: 'a4ffbc019e0b0f932e2632054e73ec521dc1e80172a00095369c53ecf4e5a6cb',
};

export const kopiaDownloadUrl = (arch: string) =>
  `https://github.com/kopia/kopia/releases/download/v${KOPIA_VERSION}/kopia-${KOPIA_VERSION}-linux-${arch}.tar.gz`;

/** Where the bundled binary lives: <app>/bin/kopia */
export const BUNDLED_KOPIA = new URL('../bin/kopia', import.meta.url).pathname;
