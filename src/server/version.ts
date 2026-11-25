import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

/**
 * Identificação do que está rodando. O arquivo VERSION (1.0.0-alpha) só muda quando alguém edita, então
 * não prova que um deploy novo aconteceu. O que prova é o COMMIT e a HORA DA COMPILAÇÃO, que o pipeline
 * injeta na imagem (build-args GIT_SHA e BUILD_TIME -> variáveis APP_COMMIT e APP_BUILT_AT).
 * Em desenvolvimento o commit vem do git e não há hora de compilação.
 */
export interface VersionInfo {
  version: string;
  /** 7 primeiros caracteres do commit, ou "local" se não for possível saber */
  commit: string;
  /** ISO 8601 da compilação da imagem; null fora do Docker */
  builtAt: string | null;
}

let cached: VersionInfo | null = null;

export function getVersionInfo(): VersionInfo {
  if (cached) return cached;

  let version = '0.0.0';
  try {
    version = fs.readFileSync(path.join(process.cwd(), 'VERSION'), 'utf8').trim() || version;
  } catch {
    // sem arquivo VERSION
  }

  let commit = (process.env.APP_COMMIT || '').trim();
  if (!commit || commit === 'unknown') {
    commit = '';
    try {
      commit = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      // sem git (container): o commit deveria ter vindo por APP_COMMIT
    }
  }

  cached = {
    version,
    commit: commit ? commit.slice(0, 7) : 'local',
    builtAt: (process.env.APP_BUILT_AT || '').trim() || null,
  };
  return cached;
}
