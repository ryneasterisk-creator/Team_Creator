#!/bin/bash
set -e
src="$(cd "$(dirname "$0")" && pwd)"
if [ "$#" -ne 1 ]; then echo 'Usage: bash apply-update.sh /path/to/working/project'; exit 1; fi
dest="$(cd "$1" && pwd)"
[ -f "$dest/package.json" ] && [ -f "$dest/main.cjs" ] || { echo 'Not a complete application folder'; exit 1; }
[ "$src" != "$dest" ] || { echo 'Already in the source folder'; exit 1; }
backup="$dest/backup-ui-$(date +%Y%m%d-%H%M%S)"; mkdir "$backup"
for f in index.html renderer.js style.css main.cjs preload.cjs draft-format.js; do if [ -f "$dest/$f" ]; then cp "$dest/$f" "$backup/"; fi; cp "$src/$f" "$dest/"; done
echo "Updated. Backup: $backup"; echo "Run npm start in: $dest"
