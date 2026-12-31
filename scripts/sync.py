#!/usr/bin/env python3
"""Assemble the public repository from the separate working repositories (sibling folders).

The full history of each is carried over: paths get the folder prefix, the author e-mail becomes the GitHub no-reply one.
The transformation is deterministic: a repeated run adds only new commits. The working repositories are not changed.
Run: python3 scripts/sync.py   (then git push)
"""
import re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
ROOT = HERE.parent
EMAIL = b'2746969+ViruSkin@users.noreply.github.com'
# The repositories were renamed aox-* → accord-* (ADR 0104). History before that commit stays under the old folder name and
# the commit itself renames the folder, so published commits do not change. The marker is the start of the commit subject,
# which is in Russian (spelled in escapes: "Renaming: AOX → Accord").
RENAME = '\u041f\u0435\u0440\u0435\u0438\u043c\u0435\u043d\u043e\u0432\u0430\u043d\u0438\u0435: AOX → Accord'.encode()
WHO = re.compile(rb'^(author|committer|tagger) (.*?)<[^>]*> (.*)$', re.S)


def git(*a, cwd=HERE, **kw):
    return subprocess.run(['git', *a], cwd=cwd, check=True, capture_output=True, **kw).stdout.decode().strip()


def prefix(path: bytes, name: bytes) -> bytes:
    return b'"' + name + b'/' + path[1:] if path.startswith(b'"') else name + b'/' + path


def put(w, body: bytes, name: bytes) -> None:
    if body.startswith(b'M '):
        _, mode, data, path = body.split(b' ', 3)
        w.write(b' '.join([b'M', mode, data, prefix(path, name)]) + b'\n')
    elif body.startswith(b'D '):
        w.write(b'D ' + prefix(body[2:], name) + b'\n')
    else:
        w.write(body + b'\n')


def carry(repo: Path) -> None:
    new = repo.name.encode()
    log = git('log', '--format=%s', cwd=repo).encode().split(b'\n')
    old = b'aox-' + new[7:] if new.startswith(b'accord-') and any(x.startswith(RENAME) for x in log) else new
    name, ref, move = old, b'refs/parts/' + new, False
    exp = subprocess.Popen(['git', 'fast-export', '--signed-commits=strip', 'HEAD'], cwd=repo, stdout=subprocess.PIPE)
    imp = subprocess.Popen(['git', 'fast-import', '--quiet', '--force'], cwd=HERE, stdin=subprocess.PIPE)
    r, w = exp.stdout, imp.stdin
    in_commit = False
    while line := r.readline():
        body = line.rstrip(b'\n')
        if body.startswith(b'data '):
            data = r.read(int(body[5:]))
            w.write(line); w.write(data)
            if in_commit and data.startswith(RENAME):
                move = old != new
            in_commit = False
        elif body.startswith((b'commit ', b'reset ')):
            in_commit = body.startswith(b'commit ')
            w.write(body.split(b' ', 1)[0] + b' ' + ref + b'\n')
        elif move and body.startswith((b'M ', b'D ')) or move and not body:
            w.write(b'R ' + old + b' ' + new + b'\n')
            name, move = new, False
            put(w, body, name)
        elif body.startswith((b'M ', b'D ')):
            put(w, body, name)
        elif m := WHO.match(body):
            w.write(m[1] + b' ' + m[2] + b'<' + EMAIL + b'> ' + m[3] + b'\n')
        else:
            w.write(line)
    w.close()
    if exp.wait() or imp.wait():
        sys.exit(f'{repo.name}: carrying over failed')


def main() -> None:
    if git('status', '--porcelain'):
        sys.exit('the public repository has uncommitted changes')
    repos = sorted(p for p in ROOT.iterdir() if p != HERE and (p / '.git').is_dir()
                   and subprocess.run(['git', 'rev-parse', '-q', '--verify', 'HEAD'], cwd=p, capture_output=True).returncode == 0)  # not before its first commit
    head = git('rev-parse', 'HEAD')
    fresh, index = [], []
    for repo in repos:
        if git('status', '--porcelain', cwd=repo):
            print(f'warning: {repo.name} has uncommitted changes, the last commit is carried over')
        carry(repo)
        tip = git('rev-parse', f'refs/parts/{repo.name}')
        if subprocess.run(['git', 'merge-base', '--is-ancestor', tip, head], cwd=HERE).returncode:
            fresh.append((repo.name, tip))
    if not fresh:
        print('nothing new'); return
    for name, tip in fresh:
        git('rm', '-r', '-q', '--cached', '--ignore-unmatch', name, name.replace('accord-', 'aox-', 1))
        git('read-tree', f'--prefix={name}/', f'{tip}:{name}')
    tree = git('write-tree')
    parents = [x for t in [head, *(t for _, t in fresh)] for x in ('-p', t)]
    msg = 'Sync: ' + ', '.join(n for n, _ in fresh)
    commit = git('commit-tree', tree, *parents, '-m', msg)
    git('reset', '--hard', commit)
    git('clean', '-fdq')   # files removed in the working repositories; the tree was clean at the start, so nothing else is lost
    print(msg)


if __name__ == '__main__':
    main()
