const { execFile } = require('child_process');
const {
  readdir, lstat, realpath, unlink, mkdir, copyFile, rename
} = require('fs').promises;
const path = require('path');
const { promisify } = require('util');
const argv = require('minimist')(process.argv.slice(2));
const execFileAsync = promisify(execFile);

const DEFAULT_CONTENT_IMAGES_PATH = argv['images-path'] || argv.images_path || argv.IMAGES_PATH || 'content/images';
const DEFAULT_CONTENT_MEDIA_PATH = argv['media-path'] || argv.media_path || argv.MEDIA_PATH || 'content/media';
const EXCLUDE_EXTENSION = argv['exclude-ext'] || argv.exclude_ext || argv.EXCLUDE_EXT || [];
const INCLUDE_SIZE_VARIANTS = Boolean(
  argv['include-size-variants'] || argv.include_size_variants || argv.INCLUDE_SIZE_VARIANTS
);
const IMAGE_PREFIX = '/content/images/';
const MEDIA_PREFIX = '/content/media/';

function prefixFor(index) {
  return index === 0 ? IMAGE_PREFIX : MEDIA_PREFIX;
}

function urlPathFor(root, filePath, prefix) {
  const relativePath = path.relative(path.resolve(root), filePath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return null;
  }
  return `${prefix}${relativePath.split(path.sep).join('/')}`;
}

function parseExtensions(excludeExtensions) {
  if (typeof excludeExtensions === 'string') {
    return excludeExtensions.split(',').map((extension) => extension.trim()).filter(Boolean);
  }
  if (Array.isArray(excludeExtensions)) {
    return excludeExtensions;
  }
  return [];
}

function isExcluded(filePath, excludeExtensions) {
  return excludeExtensions.some((extension) => filePath.endsWith(`.${extension}`));
}

async function mapPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async() => {
    while (next < items.length) {
      const current = next;
      next += 1;
      // A bounded pool keeps a large image tree from opening every file at once.
      // eslint-disable-next-line no-await-in-loop
      results[current] = await worker(items[current]);
    }
  });
  await Promise.all(runners);
  return results;
}

// Relative to the images root, Ghost stores responsive files under size/.
function isGeneratedImageSize(filePath, imagesRoot) {
  if (!imagesRoot) {
    return false;
  }
  const relativePath = path.relative(path.resolve(imagesRoot), filePath);
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return false;
  }
  const normalized = relativePath.split(path.sep).join('/');
  return normalized === 'size' || normalized.startsWith('size/');
}

// Walk one directory level at a time and never descend into symlinks. Node 26+
// recursive readdir follows directory symlinks; that would list files outside
// the upload root (e.g. content/images/linked-dir -> /elsewhere).
async function listDirectoryFiles(root) {
  const files = [];
  const queue = [root];
  while (queue.length) {
    const dir = queue.shift();
    // eslint-disable-next-line no-await-in-loop
    const entries = await readdir(dir, { withFileTypes: true });
    entries.forEach((entry) => {
      if (entry.isSymbolicLink()) {
        return;
      }
      const filePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(filePath);
        return;
      }
      if (entry.isFile()) {
        files.push(filePath);
      }
    });
  }
  return files;
}

async function collectFiles(root, excludeExtensions, prefix, options = {}) {
  const skipSizeVariants = prefix === IMAGE_PREFIX && !options.includeSizeVariants;
  const candidates = await listDirectoryFiles(root);
  const files = candidates.filter((filePath) => {
    if (skipSizeVariants && isGeneratedImageSize(filePath, root)) {
      return false;
    }
    return !isExcluded(filePath, excludeExtensions);
  });
  const described = await mapPool(files, 32, async(filePath) => {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      return null;
    }
    return {
      path: filePath,
      size: info.size,
      urlPath: urlPathFor(root, filePath, prefix)
    };
  });
  return described.filter(Boolean);
}

function folderIsMissing(folder) {
  return lstat(folder).then(() => false, (err) => err.code === 'ENOENT');
}

// First folder is images. Later folders are media. Missing roots are listed on missingFolders.
async function list(
  folders = [DEFAULT_CONTENT_IMAGES_PATH, DEFAULT_CONTENT_MEDIA_PATH],
  excludeExtensions = EXCLUDE_EXTENSION,
  options = {}
) {
  const excludedExtensions = parseExtensions(excludeExtensions);
  const includeSizeVariants = options.includeSizeVariants === undefined
    ? INCLUDE_SIZE_VARIANTS
    : Boolean(options.includeSizeVariants);
  const scanned = await Promise.all(folders.map(async(folder, index) => {
    try {
      const root = await realpath(folder);
      const files = await collectFiles(folder, excludedExtensions, prefixFor(index), {
        includeSizeVariants
      });
      return { files, missing: null, root };
    } catch (err) {
      if (err.code === 'ENOENT' && await folderIsMissing(folder)) {
        console.warn(`⚠️  Skipping missing folder: ${folder}`);
        return { files: [], missing: folder };
      }
      throw err;
    }
  }));
  const files = scanned.flatMap((entry) => entry.files);
  files.missingFolders = scanned.map((entry) => entry.missing).filter(Boolean);
  files.roots = scanned.map((entry) => entry.root).filter(Boolean);
  return files;
}

function isInsideRoot(realFile, realRoot) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realFile === realRoot || realFile.startsWith(prefix);
}

async function assertInsideRoots(file, roots, action) {
  const info = await lstat(file);
  if (info.isSymbolicLink()) {
    const error = new Error(`Refusing to ${action} symlink: ${file}`);
    error.code = 'EPERM';
    throw error;
  }
  if (!roots || !roots.length) {
    return;
  }
  const realFile = await realpath(file);
  const allowed = roots.some((root) => isInsideRoot(realFile, root));
  if (!allowed) {
    const error = new Error(`Refusing to ${action} outside upload roots: ${file}`);
    error.code = 'EPERM';
    throw error;
  }
}

function defaultPrivilegedRemove(file) {
  return execFileAsync('sudo', ['rm', '--', file]);
}

async function remove(file, options = {}) {
  await assertInsideRoots(file, options.roots, 'delete');
  try {
    await unlink(file);
  } catch (err) {
    const canEscalate = (err.code === 'EACCES' || err.code === 'EPERM') && options.fixPermissions;
    if (!canEscalate) {
      throw err;
    }
    if (!options.roots || !options.roots.length) {
      const error = new Error(`Refusing to escalate delete without upload roots: ${file}`);
      error.code = 'EPERM';
      throw error;
    }
    const run = options.runPrivileged || defaultPrivilegedRemove;
    await run(file);
  }
}

async function ensureParent(destination) {
  await mkdir(path.dirname(destination), { recursive: true });
}

async function copy(file, destination, options = {}) {
  if (options.roots) {
    await assertInsideRoots(file, options.roots, 'copy');
  }
  await ensureParent(destination);
  await copyFile(file, destination);
}

async function move(file, destination, options = {}) {
  await assertInsideRoots(file, options.roots, 'move');
  await ensureParent(destination);
  try {
    await rename(file, destination);
    return;
  } catch (err) {
    if (err.code !== 'EXDEV') {
      throw err;
    }
  }
  await copyFile(file, destination);
  await remove(file, options);
}

function destinationRoots(options = {}) {
  const images = options.imagesPath || DEFAULT_CONTENT_IMAGES_PATH;
  const media = options.mediaPath || DEFAULT_CONTENT_MEDIA_PATH;
  return [path.resolve(images), path.resolve(media)];
}

module.exports = {
  list,
  remove,
  copy,
  move,
  isGeneratedImageSize,
  destinationRoots,
  DEFAULT_CONTENT_IMAGES_PATH,
  DEFAULT_CONTENT_MEDIA_PATH
};
