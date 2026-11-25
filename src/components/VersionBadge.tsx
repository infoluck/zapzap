import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BUILD } from '../version';

interface ServerVersion {
  version: string;
  commit: string;
  builtAt: string | null;
}

const formatDate = (iso: string | null) => {
  if (!iso) return 'ambiente de desenvolvimento';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString('pt-BR');
};

/**
 * Mostra a versão publicada (versão + commit) para conferir se o deploy automático funcionou.
 * Compara o que o NAVEGADOR carregou com o que o SERVIDOR está rodando: se forem diferentes,
 * há uma versão nova publicada e a página precisa ser recarregada.
 */
export const VersionBadge: React.FC<{ className?: string }> = ({ className = '' }) => {
  const [server, setServer] = useState<ServerVersion | null>(null);

  useEffect(() => {
    let alive = true;
    fetch('/api/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (alive && j?.commit) setServer({ version: j.version, commit: j.commit, builtAt: j.builtAt ?? null });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const stale = Boolean(server && server.commit !== BUILD.commit);
  const shown = server ?? BUILD; // o servidor é a fonte da verdade sobre o que está publicado

  if (stale) {
    return (
      <button
        type="button"
        onClick={() => window.location.reload()}
        title={`Você está com a versão ${BUILD.commit}; o servidor já está na ${server!.commit}. Clique para recarregar.`}
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 hover:bg-amber-200 transition cursor-pointer ${className}`}
      >
        <RefreshCw className="w-3 h-3" />
        Nova versão publicada ({server!.commit}) — recarregar
      </button>
    );
  }

  return (
    <span
      title={`Versão ${shown.version}\nCommit ${shown.commit}\nCompilada em ${formatDate(shown.builtAt)}`}
      className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-gray-100 text-gray-500 select-all ${className}`}
    >
      v{shown.version} · {shown.commit}
    </span>
  );
};
