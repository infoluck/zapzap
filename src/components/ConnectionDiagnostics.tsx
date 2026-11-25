import React, { useEffect, useState } from 'react';
import { Activity, Copy, Trash2, Check, X } from 'lucide-react';
import { getDiagnostics, subscribeDiagnostics, clearDiagnostics, DiagEvent } from '../lib/whatsappGateway';

const KIND_STYLE: Record<DiagEvent['kind'], string> = {
  requisição: 'text-gray-600',
  estado: 'text-emerald-700 font-semibold',
  erro: 'text-red-600',
  info: 'text-blue-700',
};

interface ConnectionDiagnosticsProps {
  onClose: () => void;
}

/**
 * Registro do que o app fez e do que a Evolution respondeu (sem chaves nem conteúdo do QR).
 * Serve para entender por que uma conexão não completa: dá para copiar e enviar a quem for ajudar.
 */
export const ConnectionDiagnostics: React.FC<ConnectionDiagnosticsProps> = ({ onClose }) => {
  const [events, setEvents] = useState<DiagEvent[]>(() => getDiagnostics());
  const [copied, setCopied] = useState(false);

  useEffect(() => subscribeDiagnostics(() => setEvents(getDiagnostics())), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(events.map((e) => `${e.time} [${e.kind}] ${e.text}`).join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard indisponível: o texto continua visível para copiar à mão
    }
  };

  return (
    <div id="connection-diagnostics" className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-bold text-gray-900 flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-600" />
            Diagnóstico da conexão
            <span className="text-xs font-normal text-gray-400">({events.length} eventos)</span>
          </h3>
          <p className="text-xs text-gray-500 mt-0.5">
            O que o aplicativo fez e o que a Evolution respondeu, do mais novo para o mais antigo. Não inclui a chave
            nem o conteúdo do QR Code.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Fechar diagnóstico"
          className="p-1.5 text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded-md cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={copy}
          disabled={events.length === 0}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-300 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 cursor-pointer"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Copiado' : 'Copiar tudo'}
        </button>
        <button
          type="button"
          onClick={clearDiagnostics}
          disabled={events.length === 0}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-gray-600 hover:text-red-700 hover:bg-red-50 disabled:opacity-50 cursor-pointer"
        >
          <Trash2 className="w-3.5 h-3.5" />
          Limpar
        </button>
      </div>

      <div className="max-h-72 overflow-y-auto rounded-lg bg-gray-50 border border-gray-200 p-3 font-mono text-[11px] leading-relaxed">
        {events.length === 0 ? (
          <span className="text-gray-400">Nenhum evento ainda. Gere o QR Code ou aguarde a próxima consulta.</span>
        ) : (
          [...events].reverse().map((e) => (
            <div key={e.id} className={KIND_STYLE[e.kind]}>
              <span className="text-gray-400">{e.time}</span> [{e.kind}] {e.text}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
