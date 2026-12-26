#!/usr/bin/env python3
"""Собрать общий репозиторий из отдельных рабочих репозиториев участников (соседние папки).

История каждого переносится целиком: пути получают префикс папки, почта автора заменяется служебной почтой GitHub.
Преобразование детерминированное: повторный запуск добавляет только новые коммиты. Рабочие репозитории не меняются.
Запуск: python3 scripts/sync.py   (потом git push)
"""
import re, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
ROOT = HERE.parent
EMAIL = b'2746969+ViruSkin@users.noreply.github.com'
WHO = re.compile(rb'^(author|committer|tagger) (.*?)<[^>]*> (.*)$', re.S)


def git(*a, cwd=HERE, **kw):
    return subprocess.run(['git', *a], cwd=cwd, check=True, capture_output=True, **kw).stdout.decode().strip()


def prefix(path: bytes, name: bytes) -> bytes:
    return b'"' + name + b'/' + path[1:] if path.startswith(b'"') else name + b'/' + path


def carry(repo: Path) -> None:
    name = repo.name.encode()
    ref = b'refs/parts/' + name
    exp = subprocess.Popen(['git', 'fast-export', '--signed-commits=strip', 'HEAD'], cwd=repo, stdout=subprocess.PIPE)
    imp = subprocess.Popen(['git', 'fast-import', '--quiet', '--force'], cwd=HERE, stdin=subprocess.PIPE)
    r, w = exp.stdout, imp.stdin
    while line := r.readline():
        body = line.rstrip(b'\n')
        if body.startswith(b'data '):
            w.write(line); w.write(r.read(int(body[5:])))
        elif body.startswith((b'commit ', b'reset ')):
            w.write(body.split(b' ', 1)[0] + b' ' + ref + b'\n')
        elif body.startswith(b'M '):
            _, mode, data, path = body.split(b' ', 3)
            w.write(b' '.join([b'M', mode, data, prefix(path, name)]) + b'\n')
        elif body.startswith(b'D '):
            w.write(b'D ' + prefix(body[2:], name) + b'\n')
        elif m := WHO.match(body):
            w.write(m[1] + b' ' + m[2] + b'<' + EMAIL + b'> ' + m[3] + b'\n')
        else:
            w.write(line)
    w.close()
    if exp.wait() or imp.wait():
        sys.exit(f'{repo.name}: перенос не удался')


def main() -> None:
    if git('status', '--porcelain'):
        sys.exit('в общем репозитории есть незакоммиченные изменения')
    repos = sorted(p for p in ROOT.iterdir() if p != HERE and (p / '.git').is_dir())
    head = git('rev-parse', 'HEAD')
    fresh, index = [], []
    for repo in repos:
        if git('status', '--porcelain', cwd=repo):
            print(f'внимание: {repo.name} — есть незакоммиченное, переносится последний коммит')
        carry(repo)
        tip = git('rev-parse', f'refs/parts/{repo.name}')
        if subprocess.run(['git', 'merge-base', '--is-ancestor', tip, head], cwd=HERE).returncode:
            fresh.append((repo.name, tip))
    if not fresh:
        print('нового нет'); return
    for name, tip in fresh:
        git('rm', '-r', '-q', '--cached', '--ignore-unmatch', name)
        git('read-tree', f'--prefix={name}/', f'{tip}:{name}')
    tree = git('write-tree')
    parents = [x for t in [head, *(t for _, t in fresh)] for x in ('-p', t)]
    msg = 'Синхронизация: ' + ', '.join(n for n, _ in fresh)
    commit = git('commit-tree', tree, *parents, '-m', msg)
    git('reset', '--hard', commit)
    print(msg)


if __name__ == '__main__':
    main()
