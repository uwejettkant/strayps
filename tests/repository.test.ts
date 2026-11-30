import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findRepository } from '../src/core/repository.js';
import { cleanupTmpDirs, makeTmpDir } from './helpers/harness.js';

afterEach(() => {
  cleanupTmpDirs();
});

/** A home directory with a project folder in it, like ~ and ~/projects. */
function home(): { home: string; projects: string } {
  const homeDir = makeTmpDir('strayps-home-');
  const projects = path.join(homeDir, 'projects');
  fs.mkdirSync(projects);
  return { home: homeDir, projects };
}

describe('findRepository', () => {
  it('finds the repository a directory is in: the nearest directory above it with a .git', () => {
    const { home: homeDir, projects } = home();
    const repo = path.join(projects, 'shop');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'lib'), { recursive: true });

    expect(findRepository(repo, { homeDir })).toBe(repo);
    // a subdirectory maps to the root of its repository, as git does it
    expect(findRepository(path.join(repo, 'src', 'lib'), { homeDir })).toBe(repo);
  });

  it('takes a .git file for a repository, as worktrees and submodules have one, and the nearest one wins', () => {
    const { home: homeDir, projects } = home();
    const outer = path.join(projects, 'mono');
    const sub = path.join(outer, 'vendor', 'lib');
    fs.mkdirSync(path.join(outer, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/lib\n');

    expect(findRepository(sub, { homeDir })).toBe(sub);
    expect(findRepository(path.join(outer, 'vendor'), { homeDir })).toBe(outer);
  });

  it('never opens .git: a FIFO there would make an open hang, a link there is not followed', () => {
    const { home: homeDir, projects } = home();
    const fifoRepo = path.join(projects, 'fifo');
    fs.mkdirSync(fifoRepo);
    execFileSync('mkfifo', [path.join(fifoRepo, '.git')]);
    const linkRepo = path.join(projects, 'link');
    fs.mkdirSync(linkRepo);
    fs.symlinkSync(path.join(projects, 'nowhere'), path.join(linkRepo, '.git'));

    expect(findRepository(fifoRepo, { homeDir })).toBe(fifoRepo);
    expect(findRepository(linkRepo, { homeDir })).toBe(linkRepo);
  });

  it('finds no repository in a folder of repositories, and never takes the home directory for one, even with a .git', () => {
    // Started in ~ or ~/projects, every agent under it counted as "this repo" and nothing was ever
    // called stale; pause offered every session of the machine
    const { home: homeDir, projects } = home();
    fs.mkdirSync(path.join(projects, 'shop', '.git'), { recursive: true });
    // a dotfiles repository in the home directory
    fs.mkdirSync(path.join(homeDir, '.git'));

    expect(findRepository(projects, { homeDir })).toBeNull();
    expect(findRepository(homeDir, { homeDir })).toBeNull();
    expect(findRepository(path.join(homeDir, 'notes'), { homeDir })).toBeNull();

    // and it looks no further up than the home directory, even when a .git lies above it
    const above = makeTmpDir('strayps-above-');
    fs.mkdirSync(path.join(above, '.git'));
    const nestedHome = path.join(above, 'home');
    fs.mkdirSync(path.join(nestedHome, 'projects'), { recursive: true });
    expect(findRepository(path.join(nestedHome, 'projects'), { homeDir: nestedHome })).toBeNull();
    expect(findRepository(nestedHome, { homeDir: nestedHome })).toBeNull();
  });

  it('never takes / for a repository, even with a .git', () => {
    const seen: string[] = [];
    const everywhere = (entry: string) => {
      seen.push(entry);
      return entry === path.join('/', '.git');
    };
    expect(findRepository('/', { homeDir: '/nonexistent-home', entryExists: everywhere })).toBeNull();
    expect(findRepository('/strayps-test-nowhere', { homeDir: '/nonexistent-home', entryExists: everywhere })).toBeNull();
    expect(seen).toEqual([path.join('/strayps-test-nowhere', '.git')]);
  });

  it('finds no repository where there is no .git up to /', () => {
    const outside = makeTmpDir('strayps-outside-');
    expect(findRepository(outside, { homeDir: '/nonexistent-home' })).toBeNull();
  });

  it('answers with the real path, as working directories are reported, when it was started through a link', () => {
    const { home: homeDir, projects } = home();
    const repo = path.join(projects, 'shop');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'));
    const alias = path.join(homeDir, 'shortcut');
    fs.symlinkSync(path.join(repo, 'src'), alias);

    expect(findRepository(alias, { homeDir })).toBe(repo);
  });
});
