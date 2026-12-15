import React, { useState, useMemo, useEffect, useRef } from 'react';
import { 
  Send, 
  ShieldCheck, 
  Calendar, 
  Clock, 
  Shuffle, 
  CheckCircle2, 
  AlertTriangle, 
  Play, 
  Pause, 
  XSquare, 
  RefreshCw, 
  Sparkles, 
  Layers, 
  Smartphone, 
  FileText, 
  Sliders, 
  Users, 
  Zap,
  Info,
  Check,
  UserX,
  ShieldAlert
} from 'lucide-react';
import { 
  Contact, 
  ContactProfile, 
  MessageTemplate, 
  AntiBanSettings, 
  Campaign, 
  CampaignLogItem, 
  WhatsAppSession,
  GatewayConfig,
  ChatMessage
} from '../types';
import { generateMergedMessage, getRandomDelay } from '../lib/antiBanEngine';
import { whatsappGatewayService } from '../lib/whatsappGateway';
import { normalizeAntiBan } from '../lib/storage';
import {
  checkSendGate,
  collectSendLogs,
  consecutiveFailures,
  detectOptOutIds,
  effectiveDailyCap,
  isOptedOut,
  matchContactsByPhones,
  countSends,
  withOptOut,
} from '../lib/sendSafety';

interface MassSenderViewProps {
  session: WhatsAppSession;
  gatewayConfig: GatewayConfig;
  profiles: ContactProfile[];
  contacts: Contact[];
  templates: MessageTemplate[];
  campaigns: Campaign[];
  antiBanSettings: AntiBanSettings;
  /** conversas recebidas: usadas para achar quem respondeu SAIR */
  messages: Record<string, ChatMessage[]>;
  onSaveContacts: (contacts: Contact[]) => void;
  onSaveAntiBanSettings: (settings: AntiBanSettings) => void;
  onSaveCampaign: (campaign: Campaign) => void;
  onNavigateToConnection: () => void;
  initialProfileId?: string;
  initialTemplateId?: string;
}

export const MassSenderView: React.FC<MassSenderViewProps> = ({
  session,
  gatewayConfig,
  profiles,
  contacts,
  templates,
  campaigns,
  antiBanSettings,
  messages,
  onSaveContacts,
  onSaveAntiBanSettings,
  onSaveCampaign,
  onNavigateToConnection,
  initialProfileId,
  initialTemplateId,
}) => {
  // Campaign setup state
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    initialProfileId || profiles[0]?.id || ''
  );
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>(
    initialTemplateId ? [initialTemplateId] : templates.slice(0, 2).map((t) => t.id)
  );

  const [campaignName, setCampaignName] = useState<string>(
    `Disparo em Massa - ${new Date().toLocaleDateString('pt-BR')}`
  );

  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [onlyPending, setOnlyPending] = useState<boolean>(true);

  // Anti-ban settings local state
  const [enableSpinning, setEnableSpinning] = useState<boolean>(
    antiBanSettings.enableMessageSpinning
  );
  const [enableSpintax, setEnableSpintax] = useState<boolean>(antiBanSettings.enableSpintax);
  const [enableZeroWidth, setEnableZeroWidth] = useState<boolean>(
    antiBanSettings.enableZeroWidthNoise
  );
  const [minDelay, setMinDelay] = useState<number>(antiBanSettings.minDelaySeconds);
  const [maxDelay, setMaxDelay] = useState<number>(antiBanSettings.maxDelaySeconds);
  const [batchSize, setBatchSize] = useState<number>(antiBanSettings.batchSize);
  // Limites e segurança
  const safe = normalizeAntiBan(antiBanSettings);
  const [batchPauseMinutes, setBatchPauseMinutes] = useState<number>(safe.batchPauseMinutes);
  const [batchPauseMaxMinutes, setBatchPauseMaxMinutes] = useState<number>(safe.batchPauseMaxMinutes);
  const [dailyLimit, setDailyLimit] = useState<number>(safe.dailyLimit);
  const [hourlyLimit, setHourlyLimit] = useState<number>(safe.hourlyLimit);
  const [warmupEnabled, setWarmupEnabled] = useState<boolean>(safe.warmupEnabled);
  const [stopAfterFailures, setStopAfterFailures] = useState<number>(safe.stopAfterFailures);
  const [sendWindowEnabled, setSendWindowEnabled] = useState<boolean>(safe.sendWindowEnabled);
  const [sendWindowStart, setSendWindowStart] = useState<string>(safe.sendWindowStart);
  const [sendWindowEnd, setSendWindowEnd] = useState<string>(safe.sendWindowEnd);
  const [appendOptOutFooter, setAppendOptOutFooter] = useState<boolean>(safe.appendOptOutFooter);
  const [optOutFooterText, setOptOutFooterText] = useState<string>(safe.optOutFooterText);

  /** Todas as configurações de segurança juntas (é o que vai para o envio e para o histórico da campanha). */
  const settingsNow: AntiBanSettings = {
    ...safe,
    enableMessageSpinning: enableSpinning,
    enableSpintax,
    enableZeroWidthNoise: enableZeroWidth,
    minDelaySeconds: minDelay,
    maxDelaySeconds: maxDelay,
    batchSize,
    batchPauseMinutes,
    batchPauseMaxMinutes: Math.max(batchPauseMinutes, batchPauseMaxMinutes),
    simulateTyping: true,
    dailyLimit,
    hourlyLimit,
    warmupEnabled,
    stopAfterFailures,
    sendWindowEnabled,
    sendWindowStart,
    sendWindowEnd,
    appendOptOutFooter,
    optOutFooterText,
  };

  // Avisos e painel de quem pediu para sair
  const [stopNotice, setStopNotice] = useState<{ title: string; text: string } | null>(null);
  const [gateWait, setGateWait] = useState<string | null>(null);
  const [showOptOutPanel, setShowOptOutPanel] = useState<boolean>(false);
  const [optOutPaste, setOptOutPaste] = useState<string>('');
  const [optOutMessage, setOptOutMessage] = useState<string | null>(null);

  // Active execution state
  const [isExecuting, setIsExecuting] = useState<boolean>(false);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [currentContactIndex, setCurrentContactIndex] = useState<number>(0);
  const [countdownSeconds, setCountdownSeconds] = useState<number>(0);
  const [activeLogs, setActiveLogs] = useState<CampaignLogItem[]>([]);
  const [activeCampaignId, setActiveCampaignId] = useState<string | null>(null);

  const executionIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const isExecutingRef = useRef<boolean>(false);
  const isPausedRef = useRef<boolean>(false);
  const currentLogsRef = useRef<CampaignLogItem[]>([]);
  // Sempre o histórico mais recente (o envio roda por muito tempo e não pode ler um valor velho)
  const campaignsRef = useRef<Campaign[]>(campaigns);
  campaignsRef.current = campaigns;
  // Campanha que o próprio app pausou: não deve abrir o aviso "deseja retomar?" na mesma hora
  const autoPausedIdRef = useRef<string | null>(null);

  // Update refs
  useEffect(() => {
    isExecutingRef.current = isExecuting;
    isPausedRef.current = isPaused;
    currentLogsRef.current = activeLogs;
  }, [isExecuting, isPaused, activeLogs]);

  // Target contacts from profile
  const targetProfile = useMemo(
    () => profiles.find((p) => p.id === selectedProfileId) || profiles[0],
    [profiles, selectedProfileId]
  );

  const targetContacts = useMemo(() => {
    if (!targetProfile) return [];
    const profileContacts = contacts.filter((c) => c.profileIds.includes(targetProfile.id) && !isOptedOut(c));
    return [...profileContacts].sort((a, b) => {
      const compare = a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
      return sortDirection === 'asc' ? compare : -compare;
    });
  }, [contacts, targetProfile, sortDirection]);

  // Quem pediu para sair nunca entra na fila
  const optedOutContacts = useMemo(
    () => (targetProfile ? contacts.filter((c) => c.profileIds.includes(targetProfile.id) && isOptedOut(c)) : []),
    [contacts, targetProfile]
  );

  const previousCampaignForProfile = useMemo(() => {
    if (!targetProfile) return null;
    return campaigns
      .filter((campaign) => campaign.targetProfileId === targetProfile.id)
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0] ?? null;
  }, [campaigns, targetProfile]);

  const sentContactIdsForProfile = useMemo(() => {
    if (!previousCampaignForProfile) return new Set<string>();
    return new Set(
      previousCampaignForProfile.logs
        .filter((log) => log.status === 'success')
        .map((log) => log.contactId)
    );
  }, [previousCampaignForProfile]);

  const pendingContactsForProfile = useMemo(() => {
    return targetContacts.filter((contact) => !sentContactIdsForProfile.has(contact.id));
  }, [targetContacts, sentContactIdsForProfile]);

  const getPendingContacts = (logs: CampaignLogItem[] = []) => {
    const sentContactIds = new Set(
      logs.filter((log) => log.status === 'success').map((log) => log.contactId)
    );
    return targetContacts.filter((contact) => !sentContactIds.has(contact.id));
  };

  const buildCampaignPayload = (
    campaignId: string,
    logs: CampaignLogItem[],
    status: Campaign['status'],
    createdAtOverride?: string
  ): Campaign => ({
    id: campaignId,
    name: campaignName.trim(),
    targetProfileId: targetProfile.id,
    selectedTemplateIds,
    scheduledFor: null,
    status,
    totalContacts: targetContacts.length,
    sentCount: logs.filter((l) => l.status === 'success').length,
    failedCount: logs.filter((l) => l.status === 'failed').length,
    antiBanSettings: settingsNow,
    logs,
    createdAt: createdAtOverride ?? new Date().toISOString(),
  });

  const selectedTemplates = useMemo(() => {
    return templates.filter((t) => selectedTemplateIds.includes(t.id));
  }, [templates, selectedTemplateIds]);

  useEffect(() => {
    if (isExecuting || !targetProfile) return;

    const resumedCampaign = campaigns
      .filter((campaign) => campaign.targetProfileId === targetProfile.id)
      .filter((campaign) => campaign.status === 'running' || campaign.status === 'paused')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

    if (!resumedCampaign) return;
    if (resumedCampaign.id === autoPausedIdRef.current) return;

    const pendingContacts = getPendingContacts(resumedCampaign.logs);
    if (pendingContacts.length === 0) {
      const completedCampaign = buildCampaignPayload(
        resumedCampaign.id,
        resumedCampaign.logs,
        'completed',
        resumedCampaign.createdAt
      );
      onSaveCampaign(completedCampaign);
      return;
    }

    const shouldResume = window.confirm(
      `Foi encontrado um disparo em andamento para o perfil "${targetProfile.name}". Deseja retomar os ${pendingContacts.length} contatos pendentes?`
    );

    if (!shouldResume) return;

    setCampaignName(resumedCampaign.name || campaignName);
    setIsExecuting(true);
    setIsPaused(false);
    setCurrentContactIndex(0);
    setActiveLogs(resumedCampaign.logs);
    setActiveCampaignId(resumedCampaign.id);
    processNextContact(0, resumedCampaign.id, resumedCampaign.logs, pendingContacts);
  }, [campaigns, targetProfile, isExecuting]);

  // Toggle template selection
  const handleToggleTemplate = (templateId: string) => {
    setSelectedTemplateIds((prev) => {
      if (prev.includes(templateId)) {
        if (prev.length === 1) return prev; // keep at least one
        return prev.filter((id) => id !== templateId);
      } else {
        return [...prev, templateId];
      }
    });
  };

  // Preview simulations for anti-ban verification
  const previewSimulations = useMemo(() => {
    if (targetContacts.length === 0 || selectedTemplates.length === 0) return [];

    const sampleSlice = targetContacts.slice(0, 3);
    return sampleSlice.map((contact, idx) => {
      return {
        contact,
        ...generateMergedMessage(
          selectedTemplates,
          contact,
          targetProfile?.name,
          settingsNow,
          idx
        ),
      };
    });
  }, [targetContacts, selectedTemplates, targetProfile, enableSpinning, enableSpintax, enableZeroWidth, appendOptOutFooter, optOutFooterText]);

  // Save anti-ban settings when changed
  const handleSaveSettings = () => {
    onSaveAntiBanSettings(settingsNow);
  };

  // Lista de quem pediu para sair
  const handleScanOptOuts = () => {
    const ids = new Set(detectOptOutIds(contacts, messages));
    if (ids.size > 0) onSaveContacts(contacts.map((c) => (ids.has(c.id) ? withOptOut(c, true) : c)));
    setOptOutMessage(
      ids.size > 0
        ? `${ids.size} contato(s) pediram para sair e foram excluídos dos disparos.`
        : 'Nenhum pedido de saída novo nas conversas carregadas.'
    );
  };

  const handlePasteOptOuts = () => {
    const ids = new Set(matchContactsByPhones(contacts, optOutPaste));
    if (ids.size > 0) onSaveContacts(contacts.map((c) => (ids.has(c.id) ? withOptOut(c, true) : c)));
    setOptOutMessage(
      ids.size > 0
        ? `${ids.size} contato(s) excluídos dos disparos.`
        : 'Nenhum contato da agenda corresponde a esses números.'
    );
    setOptOutPaste('');
  };

  const handleReactivate = (contactId: string) => {
    onSaveContacts(contacts.map((c) => (c.id === contactId ? withOptOut(c, false) : c)));
  };

  // Start Mass Sending Execution
  const handleStartDispatch = () => {
    if (session.status !== 'connected') {
      alert('É necessário conectar o WhatsApp antes de iniciar os disparos.');
      onNavigateToConnection();
      return;
    }

    if (targetContacts.length === 0) {
      alert('O perfil selecionado não possui contatos vinculados.');
      return;
    }

    if (selectedTemplates.length === 0) {
      alert('Selecione ao menos um modelo de mensagem.');
      return;
    }

    // Quem respondeu SAIR desde o último disparo sai da fila agora (e fica marcado para sempre)
    const newOptOutIds = new Set(detectOptOutIds(contacts, messages));
    if (newOptOutIds.size > 0) {
      onSaveContacts(contacts.map((c) => (newOptOutIds.has(c.id) ? withOptOut(c, true) : c)));
    }

    const campaignContacts = (onlyPending ? pendingContactsForProfile : targetContacts).filter(
      (c) => !newOptOutIds.has(c.id)
    );

    if (campaignContacts.length === 0) {
      alert('Nenhum contato pendente para este perfil. Todos os contatos já foram enviados.');
      return;
    }

    // Só começa se puder enviar agora. Limite por hora: o envio espera sozinho. Horário e limite diário: volte mais tarde.
    const gate = checkSendGate(settingsNow, collectSendLogs(campaigns), Date.now());
    if (!gate.ok && gate.kind !== 'hourly') {
      alert(`Não é possível iniciar agora.\n\n${gate.message}`);
      return;
    }
    setStopNotice(null);
    autoPausedIdRef.current = null;

    const existingRunningCampaign = campaigns
      .filter((campaign) => campaign.targetProfileId === targetProfile.id)
      .filter((campaign) => campaign.status === 'running' || campaign.status === 'paused')
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

    if (existingRunningCampaign) {
      const pendingContacts = getPendingContacts(existingRunningCampaign.logs).filter((c) => !newOptOutIds.has(c.id));
      if (pendingContacts.length === 0) {
        alert('Todos os contatos deste perfil já foram enviados nesta campanha.');
        return;
      }

      handleSaveSettings();
      setIsExecuting(true);
      setIsPaused(false);
      setCurrentContactIndex(0);
      setActiveLogs(existingRunningCampaign.logs);
      setActiveCampaignId(existingRunningCampaign.id);
      alert(`Retomando disparo com ${pendingContacts.length} contatos pendentes.`);
      processNextContact(0, existingRunningCampaign.id, existingRunningCampaign.logs, pendingContacts);
      return;
    }

    // Immediate Execution
    handleSaveSettings();
    setIsExecuting(true);
    setIsPaused(false);
    setCurrentContactIndex(0);
    setActiveLogs([]);
    const campaignId = `camp_${Date.now()}`;
    setActiveCampaignId(campaignId);

    // Trigger sequential sender engine
    processNextContact(0, campaignId, [], campaignContacts);
  };

  /** Espera N segundos (contagem na tela, respeita "Pausar" e "Cancelar") e continua. */
  const waitThenContinue = (seconds: number, next: () => void) => {
    let remaining = seconds;
    setCountdownSeconds(remaining);
    const interval = setInterval(() => {
      if (!isExecutingRef.current) {
        clearInterval(interval);
        return;
      }
      if (isPausedRef.current) return;
      remaining -= 1;
      setCountdownSeconds(remaining);
      if (remaining <= 0) {
        clearInterval(interval);
        next();
      }
    }, 1000);
    executionIntervalRef.current = interval;
  };

  const processNextContact = (
    index: number,
    campaignId: string,
    currentLogs: CampaignLogItem[],
    contactQueue: Contact[] = targetContacts
  ) => {
    if (index >= contactQueue.length) {
      finishCampaign(campaignId, currentLogs, 'completed');
      return;
    }

    // Pode enviar agora? (horário permitido, limite por dia e por hora). Checa antes de CADA mensagem.
    const gate = checkSendGate(settingsNow, collectSendLogs(campaignsRef.current, currentLogs), Date.now());
    if (!gate.ok) {
      if (gate.kind === 'hourly') {
        setGateWait(gate.message ?? null);
        waitThenContinue(gate.waitSeconds ?? 60, () => processNextContact(index, campaignId, currentLogs, contactQueue));
      } else {
        autoPausedIdRef.current = campaignId;
        setGateWait(null);
        setStopNotice({
          title: 'Disparo pausado automaticamente',
          text: `${gate.message} O progresso está salvo: é só retomar depois.`,
        });
        finishCampaign(campaignId, currentLogs, 'paused');
      }
      return;
    }
    setGateWait(null);

    setCurrentContactIndex(index);
    const contact = contactQueue[index];

    // Mensagem personalizada para este contato
    const { message, templateTitle } = generateMergedMessage(
      selectedTemplates,
      contact,
      targetProfile.name,
      settingsNow,
      index
    );

    const shouldPauseAfterBatch =
      batchSize > 0 &&
      ((index + 1) % batchSize === 0) &&
      index + 1 < contactQueue.length;

    // Calculate dynamic safe delay between individual sends.
    const delay = getRandomDelay(minDelay, maxDelay);
    setCountdownSeconds(delay);

    // Deliver message after countdown
    let remaining = delay;
    const interval = setInterval(async () => {
      if (isPausedRef.current) return;

      remaining -= 1;
      setCountdownSeconds(remaining);

      if (remaining <= 0) {
        clearInterval(interval);

        // Perform real or simulated dispatch via Gateway API
        let sendResult = { success: true, messageId: undefined as string | undefined, error: undefined as string | undefined };
        try {
          const apiRes = await whatsappGatewayService.sendMessage(gatewayConfig, contact.phone, message);
          sendResult = {
            success: apiRes.success,
            messageId: apiRes.messageId,
            error: apiRes.error,
          };
        } catch (err: any) {
          sendResult = {
            success: false,
            messageId: undefined,
            error: err?.message || 'Falha de comunicação no envio.',
          };
        }

        // Record dispatch log item
        const logItem: CampaignLogItem = {
          id: `log_${Date.now()}_${index}`,
          contactId: contact.id,
          contactName: contact.name,
          contactPhone: contact.phone,
          messageSent: message,
          templateUsedTitle: templateTitle,
          status: sendResult.success ? 'success' : 'failed',
          error: sendResult.error,
          timestamp: new Date().toISOString(),
          delayUsedSeconds: delay,
        };

        const updatedLogs = [...currentLogs, logItem];
        setActiveLogs(updatedLogs);

        onSaveCampaign(
          buildCampaignPayload(
            campaignId,
            updatedLogs,
            'running',
            campaigns.find((campaign) => campaign.id === campaignId)?.createdAt ?? new Date().toISOString()
          )
        );

        // Falhas seguidas: o WhatsApp caiu ou o número foi limitado. Continuar só piora, então pausa.
        const failuresInARow = consecutiveFailures(updatedLogs);
        if (settingsNow.stopAfterFailures > 0 && failuresInARow >= settingsNow.stopAfterFailures) {
          autoPausedIdRef.current = campaignId;
          setStopNotice({
            title: 'Disparo pausado automaticamente',
            text: `${failuresInARow} falhas seguidas (último erro: ${sendResult.error || 'desconhecido'}). Confira a conexão do WhatsApp na aba Conexão antes de retomar: insistir nesse estado só piora a situação do número.`,
          });
          finishCampaign(campaignId, updatedLogs, 'paused');
          return;
        }

        // Process next if not cancelled. If we reached the configured batch limit,
        // pause for the regulator cooldown before continuing.
        if (isExecutingRef.current) {
          if (shouldPauseAfterBatch) {
            // pausa sorteada entre o mínimo e o máximo configurados (em segundos)
            const pauseMinS = Math.max(1, batchPauseMinutes * 60);
            const pauseMaxS = Math.max(pauseMinS, batchPauseMaxMinutes * 60);
            const pauseSeconds = Math.round(pauseMinS + Math.random() * (pauseMaxS - pauseMinS));
            setCountdownSeconds(pauseSeconds);
            setTimeout(() => {
              if (isExecutingRef.current && !isPausedRef.current) {
                processNextContact(index + 1, campaignId, updatedLogs, contactQueue);
              }
            }, pauseSeconds * 1000);
            return;
          }

          processNextContact(index + 1, campaignId, updatedLogs, contactQueue);
        }
      }
    }, 1000);

    executionIntervalRef.current = interval;
  };

  const finishCampaign = (
    campaignId: string,
    logs: CampaignLogItem[],
    status: Campaign['status']
  ) => {
    setIsExecuting(false);
    setIsPaused(false);
    if (executionIntervalRef.current) {
      clearInterval(executionIntervalRef.current);
    }

    const createdAt = campaigns.find((campaign) => campaign.id === campaignId)?.createdAt ?? new Date().toISOString();
    const campaign = buildCampaignPayload(campaignId, logs, status, createdAt);
    onSaveCampaign(campaign);
  };

  const handlePauseResume = () => {
    const nextPausedState = !isPaused;
    setIsPaused(nextPausedState);

    if (activeCampaignId) {
      const nextStatus: Campaign['status'] = nextPausedState ? 'paused' : 'running';
      onSaveCampaign(buildCampaignPayload(activeCampaignId, activeLogs, nextStatus, campaigns.find((campaign) => campaign.id === activeCampaignId)?.createdAt ?? new Date().toISOString()));
    }
  };

  const handleCancelExecution = () => {
    if (confirm('Deseja realmente cancelar o disparo em andamento?')) {
      if (executionIntervalRef.current) {
        clearInterval(executionIntervalRef.current);
      }
      setIsExecuting(false);
      if (activeCampaignId) {
        finishCampaign(activeCampaignId, activeLogs, 'cancelled');
      }
    }
  };

  // O que cabe hoje, de acordo com o histórico de envios
  const nowMs = Date.now();
  const allSendLogs = collectSendLogs(campaigns, activeLogs);
  const dailyCap = effectiveDailyCap(settingsNow, allSendLogs, nowMs);
  const sentLast24h = countSends(allSendLogs, nowMs, 24 * 60 * 60 * 1000);

  return (
    <div className="space-y-6">
      {/* Active Gateway Channel Info */}
      <div className="bg-white rounded-xl border border-gray-200 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs shadow-2xs">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-gray-500">Canal de Envio:</span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-bold ${
              gatewayConfig.provider === 'evolution'
                ? 'bg-emerald-100 text-emerald-800'
                : gatewayConfig.provider === 'zapi'
                ? 'bg-blue-100 text-blue-800'
                : gatewayConfig.provider === 'custom_rest'
                ? 'bg-purple-100 text-purple-800'
                : 'bg-gray-100 text-gray-700'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                gatewayConfig.provider !== 'simulator' && session.status === 'connected'
                  ? 'bg-emerald-500 animate-pulse'
                  : 'bg-gray-400'
              }`}
            />
            {gatewayConfig.provider === 'evolution'
              ? 'Evolution API (Envios Reais)'
              : gatewayConfig.provider === 'zapi'
              ? 'Z-API (Envios Reais)'
              : gatewayConfig.provider === 'custom_rest'
              ? 'Custom REST Gateway'
              : 'Modo Simulado / Demonstração'}
          </span>
          {session.phoneNumber && (
            <span className="text-gray-500 hidden sm:inline">
              via <strong className="text-gray-700">{session.phoneNumber}</strong>
            </span>
          )}
        </div>

        <button
          onClick={onNavigateToConnection}
          className="text-emerald-700 hover:text-emerald-800 font-semibold cursor-pointer underline text-[11px]"
        >
          {gatewayConfig.provider === 'simulator'
            ? 'Ativar Envio Real (Evolution / Z-API)'
            : 'Gerenciar Configurações da API'}
        </button>
      </div>

      {/* Session Connection Warning if Disconnected */}
      {session.status !== 'connected' && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
          <div className="flex items-center gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
            <div>
              <h4 className="text-sm font-bold text-amber-900">
                WhatsApp Não Conectado
              </h4>
              <p className="text-xs text-amber-800">
                Conecte sua sessão via QR Code para poder enviar as mensagens aos contatos.
              </p>
            </div>
          </div>
          <button
            onClick={onNavigateToConnection}
            className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold shadow-2xs transition cursor-pointer self-start sm:self-center shrink-0"
          >
            Conectar WhatsApp Agora
          </button>
        </div>
      )}

      {stopNotice && (
        <div role="alert" className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex items-start justify-between gap-3 shadow-2xs">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <h4 className="text-sm font-bold text-amber-900">{stopNotice.title}</h4>
              <p className="text-xs text-amber-800 mt-0.5">{stopNotice.text}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setStopNotice(null)}
            className="text-xs font-semibold text-amber-900 hover:underline cursor-pointer shrink-0"
          >
            Entendi
          </button>
        </div>
      )}

      {/* Main Campaign Configuration Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: Target & Template Selection */}
        <div className="lg:col-span-7 space-y-6">
          {/* Step 1: Target Profile */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs flex items-center justify-center">
                  1
                </span>
                Perfil de Destinatários
              </h3>

              <span className="text-xs text-gray-500 font-medium">
                Total:{' '}
                <strong className="text-emerald-700">{targetContacts.length} contatos</strong>
              </span>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700">
                Selecione o Perfil para Envio:
              </label>
              <select
                id="select-campaign-profile"
                value={selectedProfileId}
                onChange={(e) => setSelectedProfileId(e.target.value)}
                className="w-full px-3 py-2.5 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 bg-white"
              >
                {[...profiles]
                  .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }))
                  .map((p) => {
                    const count = contacts.filter((c) => c.profileIds.includes(p.id)).length;
                    return (
                      <option key={p.id} value={p.id}>
                        {p.name} ({count} contatos vinculados)
                      </option>
                    );
                  })}
              </select>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-gray-700">
                <span className="font-semibold uppercase tracking-wider">Ordem dos contatos:</span>
                <div className="inline-flex rounded-lg border border-gray-200 overflow-hidden bg-gray-50">
                  <button
                    type="button"
                    onClick={() => setSortDirection('asc')}
                    className={`px-2.5 py-1.5 text-[11px] font-semibold cursor-pointer ${
                      sortDirection === 'asc' ? 'bg-emerald-600 text-white' : 'text-gray-700 hover:bg-gray-100'
                    }`}
                  >
                    A → Z
                  </button>
                  <button
                    type="button"
                    onClick={() => setSortDirection('desc')}
                    className={`px-2.5 py-1.5 text-[11px] font-semibold cursor-pointer ${
                      sortDirection === 'desc' ? 'bg-emerald-600 text-white' : 'text-gray-700 hover:bg-gray-100'
                    }`}
                  >
                    Z → A
                  </button>
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-gray-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyPending}
                  onChange={(e) => setOnlyPending(e.target.checked)}
                  className="rounded text-emerald-600 focus:ring-emerald-500"
                />
                Enviar somente não enviados
              </label>
            </div>

            {targetContacts.length === 0 ? (
              <p className="text-xs text-amber-700 bg-amber-50 p-2.5 rounded-lg">
                ⚠️ Este perfil ainda não possui contatos. Vá para a aba &ldquo;Perfis &amp; Vínculo&rdquo; para vincular contatos a este perfil.
              </p>
            ) : (
              <div className="text-xs text-gray-600 bg-gray-50 p-3 rounded-lg flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <span>
                  Disparo direcionado para:{' '}
                  <strong className="text-gray-900">{targetProfile?.name}</strong>
                </span>
                <div className="flex items-center gap-3 flex-wrap">
                  <span className="text-emerald-600 font-semibold flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Lista pronta ({onlyPending ? pendingContactsForProfile.length : targetContacts.length})
                  </span>
                  {sentContactIdsForProfile.size > 0 && (
                    <span className="text-amber-700 font-semibold">
                      {sentContactIdsForProfile.size} já enviados
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Quem pediu para sair */}
            <div className="border border-gray-200 rounded-lg">
              <button
                type="button"
                id="btn-toggle-optout"
                onClick={() => setShowOptOutPanel((v) => !v)}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 rounded-lg cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  <UserX className="w-4 h-4 text-gray-500" />
                  Pediram para sair (não recebem mensagens)
                </span>
                <span className="px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">
                  {optedOutContacts.length} neste perfil
                </span>
              </button>

              {showOptOutPanel && (
                <div className="px-3 pb-3 pt-3 space-y-3 border-t border-gray-100">
                  <p className="text-[11px] text-gray-500 leading-snug">
                    Quem responde SAIR (ou PARAR, CANCELAR…) fica nesta lista e nunca entra em um disparo. O app
                    procura esses pedidos nas conversas sempre que um disparo começa. Você também pode procurar agora ou
                    colar números para excluir.
                  </p>
                  <button
                    type="button"
                    onClick={handleScanOptOuts}
                    className="px-3 py-1.5 rounded-lg border border-gray-300 text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer"
                  >
                    Procurar pedidos nas conversas
                  </button>
                  <div className="space-y-1.5">
                    <textarea
                      value={optOutPaste}
                      onChange={(e) => setOptOutPaste(e.target.value)}
                      rows={2}
                      placeholder="Cole números (um por linha) para excluir dos disparos"
                      className="w-full px-3 py-2 rounded-lg border border-gray-300 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    <button
                      type="button"
                      onClick={handlePasteOptOuts}
                      disabled={!optOutPaste.trim()}
                      className="px-3 py-1.5 rounded-lg bg-gray-800 text-white text-xs font-medium hover:bg-gray-900 disabled:opacity-50 cursor-pointer"
                    >
                      Excluir estes números
                    </button>
                  </div>
                  {optOutMessage && <p className="text-[11px] font-semibold text-emerald-700">{optOutMessage}</p>}
                  {optedOutContacts.length > 0 && (
                    <ul className="max-h-40 overflow-y-auto divide-y divide-gray-100 border border-gray-200 rounded-lg text-xs">
                      {optedOutContacts.map((c) => (
                        <li key={c.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
                          <span className="truncate">
                            {c.name} <span className="font-mono text-gray-400">{c.phone}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => handleReactivate(c.id)}
                            className="text-emerald-700 hover:underline shrink-0 cursor-pointer"
                          >
                            Reativar
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Step 2: Templates & Message Merging Options */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs flex items-center justify-center">
                  2
                </span>
                Mensagens Pré-definidas &amp; Mesclagem
              </h3>

              <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md">
                {selectedTemplateIds.length} selecionado(s)
              </span>
            </div>

            {/* Anti-Ban Message Spinning Toggle Card */}
            <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl p-4 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                    <Shuffle className="w-4 h-4" />
                  </div>
                  <div>
                    <h4 className="text-xs font-bold text-emerald-950 uppercase tracking-wider">
                      Mesclagem Anti-Bloqueio do WhatsApp
                    </h4>
                    <p className="text-xs text-emerald-800 mt-0.5">
                      Alterna os modelos selecionados (e as variações do Spintax) para que cada contato receba uma mensagem diferente e mais pessoal.
                    </p>
                  </div>
                </div>

                <label className="relative inline-flex items-center cursor-pointer shrink-0">
                  <input
                    type="checkbox"
                    checked={enableSpinning}
                    onChange={(e) => setEnableSpinning(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-9 h-5 bg-gray-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-emerald-600"></div>
                </label>
              </div>

              {enableSpinning && enableZeroWidth && (
                <p className="pt-2 text-[11px] text-amber-800">
                  ⚠️ Os caracteres invisíveis tentam driblar a detecção de mensagens repetidas do WhatsApp, o que vai contra
                  as políticas deles, e podem quebrar links e telefones. Recomendamos deixar desligado.
                </p>
              )}
              {enableSpinning && (
                <div className="pt-2 border-t border-emerald-200/60 flex flex-wrap gap-4 text-[11px] text-emerald-900 font-medium">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableSpintax}
                      onChange={(e) => setEnableSpintax(e.target.checked)}
                      className="rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    Resolver Spintax dinâmico
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enableZeroWidth}
                      onChange={(e) => setEnableZeroWidth(e.target.checked)}
                      className="rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    Caracteres invisíveis (não recomendado)
                  </label>
                </div>
              )}
            </div>

            {/* Template selector list */}
            <div className="space-y-2">
              <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700">
                Selecione os Modelos para Rotação / Disparo:
              </label>

              <div className="divide-y divide-gray-100 border border-gray-200 rounded-lg overflow-hidden max-h-60 overflow-y-auto">
                {templates.map((tpl) => {
                  const isChecked = selectedTemplateIds.includes(tpl.id);
                  return (
                    <div
                      key={tpl.id}
                      onClick={() => handleToggleTemplate(tpl.id)}
                      className={`p-3 flex items-start gap-3 hover:bg-gray-50 transition cursor-pointer ${
                        isChecked ? 'bg-emerald-50/40' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => {}}
                        className="mt-1 rounded text-emerald-600 focus:ring-emerald-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-gray-900 truncate">
                            {tpl.title}
                          </span>
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-gray-100 text-gray-600 shrink-0">
                            {tpl.category}
                          </span>
                        </div>
                        <p className="text-[11px] text-gray-500 truncate mt-0.5">
                          {tpl.content}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Step 3: Anti-Ban Delay & Protection Parameters */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-4">
            <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs flex items-center justify-center">
                3
              </span>
              Configurações do Algoritmo Anti-Bloqueio
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Intervalo Mínimo (segundos)
                </label>
                <input
                  type="number"
                  min={2}
                  max={60}
                  value={minDelay}
                  onChange={(e) => setMinDelay(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Intervalo Máximo (segundos)
                </label>
                <input
                  type="number"
                  min={3}
                  max={120}
                  value={maxDelay}
                  onChange={(e) => setMaxDelay(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Tamanho do lote
                </label>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={batchSize}
                  onChange={(e) => setBatchSize(Math.max(1, Number(e.target.value) || 1))}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                <div className="mt-2 flex flex-wrap gap-2">
                  {[10, 25, 50, 100].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setBatchSize(preset)}
                      className={`px-2.5 py-1 rounded-full text-[10px] font-bold border transition ${
                        batchSize === preset
                          ? 'bg-emerald-100 border-emerald-500 text-emerald-900'
                          : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Pausa mínima entre lotes (minutos)
                </label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={batchPauseMinutes}
                  onChange={(e) => {
                    const v = Math.max(1, Number(e.target.value) || 1);
                    setBatchPauseMinutes(v);
                    if (batchPauseMaxMinutes < v) setBatchPauseMaxMinutes(v);
                  }}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Pausa máxima entre lotes (minutos)
                </label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={batchPauseMaxMinutes}
                  onChange={(e) => setBatchPauseMaxMinutes(Math.max(1, Number(e.target.value) || 1))}
                  onBlur={() => setBatchPauseMaxMinutes((m) => Math.max(m, batchPauseMinutes))}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div className="sm:col-span-2">
                <p className="text-xs text-gray-500">
                  🛡️ <strong>Variação Humana:</strong> Entre cada envio, o sistema aguarda um tempo randômico entre {minDelay}s e {maxDelay}s. Quando o lote atingir {batchSize} contatos, ele faz uma pausa preventiva sorteada entre {batchPauseMinutes} e {Math.max(batchPauseMinutes, batchPauseMaxMinutes)} minuto(s) antes de continuar.
                </p>
              </div>
            </div>

            {/* Limites e segurança do número */}
            <div className="border-t border-gray-100 pt-4 space-y-4">
              <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-emerald-600" />
                Limites e segurança do número
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="limit-hourly" className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                    Máximo por hora
                  </label>
                  <input
                    id="limit-hourly"
                    type="number"
                    min={1}
                    max={500}
                    value={hourlyLimit}
                    onChange={(e) => setHourlyLimit(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>

                <div>
                  <label htmlFor="limit-daily" className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                    Máximo por dia (24 h)
                  </label>
                  <input
                    id="limit-daily"
                    type="number"
                    min={1}
                    max={2000}
                    value={dailyLimit}
                    onChange={(e) => setDailyLimit(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>

                <div>
                  <label htmlFor="limit-failures" className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                    Pausar após falhas seguidas
                  </label>
                  <input
                    id="limit-failures"
                    type="number"
                    min={0}
                    max={50}
                    value={stopAfterFailures}
                    onChange={(e) => setStopAfterFailures(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <span className="text-[11px] text-gray-500 mt-1 block">0 desliga a parada automática.</span>
                </div>

                <label className="flex items-start gap-2 text-xs text-gray-700 cursor-pointer pt-5">
                  <input
                    type="checkbox"
                    checked={warmupEnabled}
                    onChange={(e) => setWarmupEnabled(e.target.checked)}
                    className="mt-0.5 rounded text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>
                    <strong>Aquecimento gradual:</strong> o limite diário começa em 20 mensagens e dobra a cada dia desde o
                    primeiro envio.
                  </span>
                </label>

                <div className="sm:col-span-2 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sendWindowEnabled}
                      onChange={(e) => setSendWindowEnabled(e.target.checked)}
                      className="rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    <strong>Só enviar dentro do horário permitido</strong>
                  </label>
                  {sendWindowEnabled && (
                    <div className="flex items-center gap-2 text-xs text-gray-700">
                      das
                      <input
                        type="time"
                        value={sendWindowStart}
                        onChange={(e) => setSendWindowStart(e.target.value || '08:00')}
                        aria-label="Início do horário permitido"
                        className="px-2 py-1.5 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                      às
                      <input
                        type="time"
                        value={sendWindowEnd}
                        onChange={(e) => setSendWindowEnd(e.target.value || '20:00')}
                        aria-label="Fim do horário permitido"
                        className="px-2 py-1.5 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                      <span className="text-gray-400">(horário do seu computador)</span>
                    </div>
                  )}
                </div>

                <div className="sm:col-span-2 space-y-2">
                  <label className="flex items-center gap-2 text-xs text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={appendOptOutFooter}
                      onChange={(e) => setAppendOptOutFooter(e.target.checked)}
                      className="rounded text-emerald-600 focus:ring-emerald-500"
                    />
                    <strong>Incluir em cada mensagem como sair da lista</strong>
                  </label>
                  {appendOptOutFooter && (
                    <input
                      type="text"
                      value={optOutFooterText}
                      onChange={(e) => setOptOutFooterText(e.target.value)}
                      aria-label="Texto para sair da lista"
                      className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  )}
                </div>
              </div>

              <p id="send-capacity" className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-3">
                📊 Nas últimas 24 h: <strong>{sentLast24h}</strong> mensagens enviadas. Hoje cabem até{' '}
                <strong>{dailyCap.cap}</strong>
                {dailyCap.limitedByWarmup && <> (aquecimento: dia {dailyCap.warmupDay + 1})</>}. Se a campanha passar disso,
                ela pausa sozinha e o progresso fica salvo.
              </p>
            </div>
          </div>
        </div>

        {/* Right Column: Scheduling, Simulator & Dispatch Trigger */}
        <div className="lg:col-span-5 space-y-6">
          {/* Step 4: Campaign Name & Scheduling */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-4">
            <h3 className="text-sm font-bold text-gray-900 flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-xs flex items-center justify-center">
                4
              </span>
              Identificação
            </h3>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-gray-700 mb-1">
                  Nome da Campanha
                </label>
                <input
                  type="text"
                  value={campaignName}
                  onChange={(e) => setCampaignName(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  required
                />
              </div>

              <div className="flex items-start gap-2 text-[11px] text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-2.5">
                <Info className="w-4 h-4 shrink-0 mt-px text-emerald-600" />
                <span>
                  O envio começa quando você clicar e continua enquanto esta página estiver aberta. O agendamento foi
                  retirado: ele só guardava a campanha e nenhum envio era disparado no horário marcado.
                </span>
              </div>
            </div>
          </div>

          {/* Anti-Ban Live Preview Simulator */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-gray-900 uppercase tracking-wider flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-purple-600" />
                Simulador de Mesclagem Prévia (Amostra)
              </h3>
              <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                Anti-Bloqueio Ativo
              </span>
            </div>
            <p className="text-[11px] text-gray-500 leading-snug">
              Veja como cada destinatário do perfil receberá uma variação personalizada e exclusiva:
            </p>

            <div className="space-y-2.5 max-h-[260px] overflow-y-auto pr-1">
              {previewSimulations.length === 0 ? (
                <p className="text-xs text-gray-400 italic">
                  Selecione um perfil com contatos para ver a prévia das mensagens.
                </p>
              ) : (
                previewSimulations.map((sim, i) => (
                  <div
                    key={sim.contact.id}
                    className="p-3 bg-gray-50 rounded-lg border border-gray-200 text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-bold text-gray-900">
                        Destinatário {i + 1}: {sim.contact.name}
                      </span>
                      <span className="text-gray-400 font-mono">{sim.contact.phone}</span>
                    </div>

                    <p className="text-gray-700 font-mono text-[11px] bg-white p-2 rounded border border-gray-100 whitespace-pre-wrap leading-relaxed">
                      {sim.message}
                    </p>

                    <div className="flex flex-wrap gap-1 text-[10px] text-emerald-700">
                      {sim.appliedTechniques.map((t, idx) => (
                        <span key={idx} className="bg-emerald-50 px-1.5 py-0.2 rounded">
                          ✓ {t}
                        </span>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Action Trigger Button */}
          <div className="bg-white rounded-xl border border-gray-200 p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between text-xs text-gray-600">
              <span>Destinatários:</span>
              <strong className="text-gray-900">{targetContacts.length} contatos</strong>
            </div>
            <div className="flex items-center justify-between text-xs text-gray-600">
              <span>Modo Anti-Bloqueio:</span>
              <strong className="text-emerald-700">
                {enableSpinning ? 'Ativo (Rotação & Spintax)' : 'Padrão'}
              </strong>
            </div>

            <button
              id="btn-trigger-mass-sender"
              onClick={handleStartDispatch}
              disabled={isExecuting || targetContacts.length === 0}
              className="w-full py-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-300 text-white font-bold rounded-xl text-sm shadow-md transition flex items-center justify-center gap-2 cursor-pointer disabled:cursor-not-allowed"
            >
              <Play className="w-4 h-4 fill-white" />
              Iniciar Disparo em Massa Agora
            </button>
          </div>
        </div>
      </div>

      {/* Live Execution Modal / Progress Monitor */}
      {isExecuting && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full p-6 shadow-2xl space-y-5">
            {/* Header of Modal */}
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                  Disparo em Execução
                </span>
                <h3 className="text-base font-bold text-gray-900 mt-1">
                  {campaignName}
                </h3>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={handlePauseResume}
                  className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  {isPaused ? (
                    <>
                      <Play className="w-3.5 h-3.5" /> Retomar
                    </>
                  ) : (
                    <>
                      <Pause className="w-3.5 h-3.5" /> Pausar
                    </>
                  )}
                </button>
                <button
                  onClick={handleCancelExecution}
                  className="px-3 py-1.5 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <XSquare className="w-3.5 h-3.5" /> Cancelar
                </button>
              </div>
            </div>

            {/* Progress bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-gray-700">
                <span>
                  Progresso: {activeLogs.filter((log) => log.status === 'success').length} enviados •{' '}
                  {activeLogs.filter((log) => log.status === 'failed').length} falhas •{' '}
                  {Math.max(targetContacts.length - activeLogs.length, 0)} pendentes
                </span>
                <span>
                  {Math.round(
                    ((activeLogs.filter((log) => log.status === 'success').length) /
                      (targetContacts.length || 1)) *
                      100
                  )}%
                </span>
              </div>
              <div className="w-full bg-gray-200 rounded-full h-3 overflow-hidden">
                <div
                  className="bg-emerald-600 h-3 rounded-full transition-all duration-300"
                  style={{
                    width: `${
                      (activeLogs.filter((log) => log.status === 'success').length /
                        (targetContacts.length || 1)) *
                      100
                    }%`,
                  }}
                />
              </div>
            </div>

            {/* Current contact & Anti-ban delay countdown */}
            <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl p-4 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-emerald-600 text-white flex items-center justify-center shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-[11px] text-emerald-800 font-semibold block uppercase">
                    Destinatário Atual ({currentContactIndex + 1}/{targetContacts.length}):
                  </span>
                  <span className="text-sm font-bold text-gray-900">
                    {targetContacts[currentContactIndex]?.name} (
                    {targetContacts[currentContactIndex]?.phone})
                  </span>
                </div>
              </div>

              <div className="text-right">
                <span className="text-[10px] text-gray-500 block uppercase font-semibold">
                  Delay Seguro:
                </span>
                <span className="text-sm font-bold text-emerald-800 font-mono flex items-center gap-1 justify-end">
                  <Clock className="w-3.5 h-3.5 animate-spin" /> {countdownSeconds}s
                </span>
              </div>
            </div>

            {gateWait && (
              <p role="status" className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2.5">
                {gateWait}
              </p>
            )}

            {/* Live Feed Logs */}
            <div className="space-y-2">
              <span className="text-xs font-bold text-gray-700 uppercase tracking-wider block">
                Log de Envios em Tempo Real:
              </span>
              <div className="max-h-48 overflow-y-auto space-y-2 bg-gray-50 p-3 rounded-xl border border-gray-200">
                {activeLogs.length === 0 ? (
                  <p className="text-xs text-gray-400 text-center py-4">
                    Iniciando conexão e preparando primeiro disparo seguro...
                  </p>
                ) : (
                  activeLogs.map((log) => (
                    <div
                      key={log.id}
                      className="bg-white p-2.5 rounded-lg border border-gray-200 text-xs flex items-start justify-between gap-3 shadow-2xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-gray-900">{log.contactName}</span>
                          <span className="text-gray-400 font-mono text-[10px]">
                            {log.contactPhone}
                          </span>
                        </div>
                        <p className="text-gray-600 truncate text-[11px]">{log.messageSent}</p>
                      </div>

                      {log.status === 'success' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded text-[10px] font-bold shrink-0">
                          <Check className="w-3 h-3" /> Enviado ({log.delayUsedSeconds}s)
                        </span>
                      ) : (
                        <span
                          title={log.error}
                          className="inline-flex items-center gap-1 text-red-700 bg-red-50 px-2 py-0.5 rounded text-[10px] font-bold shrink-0"
                        >
                          <AlertTriangle className="w-3 h-3" /> Falhou
                        </span>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
