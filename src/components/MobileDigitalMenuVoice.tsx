import React, { useEffect, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  CheckCircle2,
  Check,
  Plus,
  Send,
  ShieldAlert,
  Lock,
  AlertTriangle,
  ShoppingBag,
  Trash2,
  Pencil,
  MessageSquare,
  X,
  RotateCcw,
} from 'lucide-react';
import { KioskProfile, MenuItem, OrderItemEntry, UmbrellaSession } from '../data/kiosksData';
import { ResilientImage } from './ResilientImage';
import {
  parseVoiceOrder,
  UnrecognizedVoiceSegment,
  EMPTY_MENU_VOICE_MESSAGE,
  MENU_LOAD_ERROR_VOICE_MESSAGE,
  getAvailableMenuItems,
  collectSpeechRecognitionTranscript,
} from '../utils/voiceOrderParser.js';

export interface CartItem {
  id: string; // ID único da entrada no carrinho (para permitir mesmo produto com observações diferentes)
  item: MenuItem;
  quantity: number;
  notes: string;
}

interface MobileDigitalMenuVoiceProps {
  kiosk: KioskProfile;
  activeUmbrella: UmbrellaSession;
  currentDeviceId?: string;
  onPlaceOrder: (order: Omit<OrderItemEntry, 'id' | 'timestamp'>) => Promise<boolean | void> | void;
  onPlaceOrderBatch?: (orders: Array<Omit<OrderItemEntry, 'id' | 'timestamp'>>) => Promise<boolean | void> | void;
  onAcceptOrder: (orderId: string) => void;
  onDeliverOrder?: (orderId: string, verifiedCode?: string) => void;
  onConfirmOrderReceipt?: (orderId: string, pin: string) => Promise<{ success: boolean; errorMessage?: string }>;
  onToggleMenuStock: (menuItemId: string) => void;
  onNavigateToCheckIn?: () => void;
}

export const MobileDigitalMenuVoice: React.FC<MobileDigitalMenuVoiceProps> = React.memo(({
  kiosk,
  activeUmbrella,
  currentDeviceId = 'dev_primary_titular',
  onPlaceOrder,
  onPlaceOrderBatch,
  onAcceptOrder,
  onDeliverOrder,
  onConfirmOrderReceipt,
  onToggleMenuStock,
  onNavigateToCheckIn,
}) => {
  const [activeCategory, setActiveCategory] = useState<string>('Todos');
  const [cart, setCart] = useState<Record<string, CartItem>>({});
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isListening, setIsListening] = useState<boolean>(false);
  const [voiceText, setVoiceText] = useState<string>('');
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const [errorNotice, setErrorNotice] = useState<string | null>(null);

  // Refs para controle seguro do ciclo de vida do reconhecimento de voz
  const recognitionRef = useRef<any>(null);
  const isListeningRef = useRef<boolean>(false);
  const isStoppingRef = useRef<boolean>(false);
  const userStoppedRef = useRef<boolean>(false);
  const sessionIdRef = useRef<number>(0);
  const processedSessionIdRef = useRef<number | null>(null);
  const latestTranscriptRef = useRef<string>('');
  const stopFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const confirmingReviewRef = useRef<boolean>(false);
  const prevSessionKeyRef = useRef<string>(
    `${kiosk?.id ?? ''}:${activeUmbrella?.umbrellaNumber ?? ''}:${activeUmbrella?.activeSaleId ?? ''}`
  );

  // Modal para adicionar/editar item com observação individual
  const [itemModal, setItemModal] = useState<{
    isOpen: boolean;
    item: MenuItem | null;
    cartItemId?: string; // Se for edição de item já existente no carrinho
    quantity: number;
    notes: string;
  }>({
    isOpen: false,
    item: null,
    quantity: 1,
    notes: '',
  });

  // Modal para revisão do pedido por voz com múltiplos itens
  const [voiceReview, setVoiceReview] = useState<{
    isOpen: boolean;
    transcript: string;
    items: Array<{
      tempId: string;
      item: MenuItem;
      quantity: number;
      notes: string;
    }>;
    unrecognized: UnrecognizedVoiceSegment[];
  } | null>(null);

  // Edição inline de observação dentro do modal de revisão de voz
  const [editingReviewItemNotes, setEditingReviewItemNotes] = useState<{
    tempId: string;
    itemName: string;
    notes: string;
  } | null>(null);

  const {
    safeMenu,
    availableItems: inStockItems,
    hasLoadError: menuHasLoadError,
  } = getAvailableMenuItems(kiosk?.menu);

  // Categorias derivadas exclusivamente dos produtos disponíveis no cardápio
  const categories = [
    'Todos',
    ...Array.from(new Set(inStockItems.map((m) => m.category).filter(Boolean))),
  ];

  const isComandaOpen = activeUmbrella.status !== 'Livre';
  const isAuthorizedDevice = Boolean(
    isComandaOpen &&
      (!activeUmbrella.registeredDeviceId ||
        activeUmbrella.registeredDeviceId === currentDeviceId)
  );

  const visibleItems = inStockItems.filter((item) => {
    if (activeCategory === 'Todos') return true;
    return item.category === activeCategory;
  });

  const selectedCartItems = Object.values(cart);
  const totalSelectedCount = selectedCartItems.reduce((sum, ci) => sum + ci.quantity, 0);
  const totalSelectedPrice = selectedCartItems.reduce(
    (sum, ci) => sum + ci.item.price * ci.quantity,
    0
  );

  // Abre modal para adicionar produto com observação opcional
  const handleOpenAddModal = (item: MenuItem) => {
    setErrorNotice(null);
    setSuccessNotice(null);
    setItemModal({
      isOpen: true,
      item,
      quantity: 1,
      notes: '',
    });
  };

  // Abre modal para editar observação ou quantidade de um item já no carrinho
  const handleOpenEditModal = (cartEntry: CartItem) => {
    setErrorNotice(null);
    setSuccessNotice(null);
    setItemModal({
      isOpen: true,
      item: cartEntry.item,
      cartItemId: cartEntry.id,
      quantity: cartEntry.quantity,
      notes: cartEntry.notes || '',
    });
  };

  // Salva item a partir do modal
  const handleSaveModalItem = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!itemModal.item) return;

    const trimmedNotes = itemModal.notes.trim().substring(0, 200);
    const qty = Math.max(1, itemModal.quantity);

    setCart((prev) => {
      const copy = { ...prev };
      if (itemModal.cartItemId && copy[itemModal.cartItemId]) {
        // Atualizando item existente
        copy[itemModal.cartItemId] = {
          ...copy[itemModal.cartItemId],
          quantity: qty,
          notes: trimmedNotes,
        };
      } else {
        // Novo item adicionado
        // Se já existir exatamente o mesmo item com exatamente a mesma observação, agrupa quantidade
        const existingKey = Object.keys(copy).find(
          (k) => copy[k].item.id === itemModal.item!.id && (copy[k].notes || '') === trimmedNotes
        );
        if (existingKey) {
          copy[existingKey] = {
            ...copy[existingKey],
            quantity: copy[existingKey].quantity + qty,
          };
        } else {
          const newCartId = `cart_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          copy[newCartId] = {
            id: newCartId,
            item: itemModal.item!,
            quantity: qty,
            notes: trimmedNotes,
          };
        }
      }
      return copy;
    });

    setItemModal({
      isOpen: false,
      item: null,
      quantity: 1,
      notes: '',
    });
  };

  // Alterna seleção rápida de um produto (abre modal para personalização ou remove se só houver 1)
  const handleToggleProduct = (item: MenuItem) => {
    setErrorNotice(null);
    setSuccessNotice(null);
    const existingEntries = Object.values(cart).filter((c) => c.item.id === item.id);
    if (existingEntries.length === 1 && !existingEntries[0].notes) {
      // Já está selecionado sem observação: desmarca
      handleRemoveItem(existingEntries[0].id);
    } else {
      // Abre modal de customização para adicionar
      handleOpenAddModal(item);
    }
  };

  const handleUpdateQuantity = (cartItemId: string, delta: number) => {
    setCart((prev) => {
      const entry = prev[cartItemId];
      if (!entry) return prev;
      const nextQty = entry.quantity + delta;
      if (nextQty <= 0) {
        const copy = { ...prev };
        delete copy[cartItemId];
        return copy;
      }
      return {
        ...prev,
        [cartItemId]: {
          ...entry,
          quantity: nextQty,
        },
      };
    });
  };

  const handleRemoveItem = (cartItemId: string) => {
    setCart((prev) => {
      const copy = { ...prev };
      delete copy[cartItemId];
      return copy;
    });
  };

  const clearStopFallbackTimer = () => {
    if (stopFallbackTimerRef.current !== null) {
      clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
  };

  const detachAndClearRecognition = (shouldAbort: boolean) => {
    clearStopFallbackTimer();
    const current = recognitionRef.current;
    recognitionRef.current = null;
    if (!current) return;
    current.onresult = null;
    current.onerror = null;
    current.onend = null;
    if (shouldAbort) {
      try {
        if (typeof current.abort === 'function') {
          current.abort();
        } else if (typeof current.stop === 'function') {
          current.stop();
        }
      } catch {
        // Ignora erro ao encerrar instância já finalizada pelo navegador
      }
    }
  };

  const applyRecognizedVoice = (text: string) => {
    const cleanText = text.trim();
    if (!cleanText) return;

    const currentMenuState = getAvailableMenuItems(kiosk?.menu);
    if (currentMenuState.hasLoadError) {
      setErrorNotice(MENU_LOAD_ERROR_VOICE_MESSAGE);
      return;
    }
    if (currentMenuState.availableItems.length === 0) {
      setErrorNotice(EMPTY_MENU_VOICE_MESSAGE);
      return;
    }

    setVoiceText(cleanText);
    try {
      const parseResult = parseVoiceOrder(cleanText, currentMenuState.safeMenu);

      const reviewItems = parseResult.matchedItems.map((m, idx) => ({
        tempId: `review_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        item: m.item,
        quantity: m.quantity,
        notes: m.notes || '',
      }));

      confirmingReviewRef.current = false;
      setVoiceReview({
        isOpen: true,
        transcript: cleanText,
        items: reviewItems,
        unrecognized: parseResult.unrecognizedSegments,
      });
    } catch {
      setErrorNotice('Não foi possível interpretar o pedido por voz agora. Use o cardápio por toque para continuar.');
    }
  };

  const finalizeVoiceSession = (
    sessionId: number,
    options?: { fromManualStop?: boolean; errorNoticeMessage?: string; forceAbort?: boolean }
  ) => {
    if (sessionId !== sessionIdRef.current) return;
    detachAndClearRecognition(Boolean(options?.forceAbort));
    isListeningRef.current = false;
    isStoppingRef.current = false;
    if (isMountedRef.current) {
      setIsListening(false);
    }

    if (processedSessionIdRef.current === sessionId) return;
    processedSessionIdRef.current = sessionId;

    if (!isMountedRef.current) return;

    if (options?.errorNoticeMessage && !userStoppedRef.current) {
      setErrorNotice(options.errorNoticeMessage);
      return;
    }

    const capturedTranscript = latestTranscriptRef.current.trim();
    if (capturedTranscript) {
      applyRecognizedVoice(capturedTranscript);
    } else if (options?.fromManualStop) {
      setErrorNotice(
        'Nenhuma fala foi detectada antes de parar o microfone. Toque no microfone e tente falar novamente.'
      );
    } else if (!options?.errorNoticeMessage) {
      setErrorNotice('Nenhuma fala foi detectada. Toque no microfone e tente falar novamente.');
    }
  };

  const handleStopVoice = () => {
    if (isStoppingRef.current && stopFallbackTimerRef.current !== null) {
      return;
    }
    isStoppingRef.current = true;
    userStoppedRef.current = true;
    isListeningRef.current = false;
    setIsListening(false);

    const activeSessionId = sessionIdRef.current;
    const recognition = recognitionRef.current;

    if (!recognition) {
      finalizeVoiceSession(activeSessionId, { fromManualStop: true });
      return;
    }

    clearStopFallbackTimer();
    stopFallbackTimerRef.current = setTimeout(() => {
      finalizeVoiceSession(activeSessionId, { fromManualStop: true, forceAbort: true });
    }, 450);

    try {
      if (typeof recognition.stop === 'function') {
        recognition.stop();
      } else if (typeof recognition.abort === 'function') {
        recognition.abort();
      } else {
        finalizeVoiceSession(activeSessionId, { fromManualStop: true });
      }
    } catch {
      finalizeVoiceSession(activeSessionId, { fromManualStop: true, forceAbort: true });
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      userStoppedRef.current = true;
      isStoppingRef.current = false;
      sessionIdRef.current += 1;
      isListeningRef.current = false;
      detachAndClearRecognition(true);
    };
  }, []);

  useEffect(() => {
    const nextSessionKey = `${kiosk?.id ?? ''}:${activeUmbrella?.umbrellaNumber ?? ''}:${activeUmbrella?.activeSaleId ?? ''}`;
    const sessionChanged = nextSessionKey !== prevSessionKeyRef.current;
    prevSessionKeyRef.current = nextSessionKey;

    if (sessionChanged) {
      // Ao trocar de quiosque, guarda-sol ou sessão de comanda, encerra qualquer captura pendente com segurança
      userStoppedRef.current = true;
      isStoppingRef.current = false;
      sessionIdRef.current += 1;
      processedSessionIdRef.current = null;
      latestTranscriptRef.current = '';
      isListeningRef.current = false;
      confirmingReviewRef.current = false;
      detachAndClearRecognition(true);
      setIsListening(false);
      setVoiceText('');
      setVoiceReview(null);
      setCart({});
      return;
    }

    if (!isComandaOpen && (isListeningRef.current || recognitionRef.current)) {
      userStoppedRef.current = true;
      isStoppingRef.current = false;
      sessionIdRef.current += 1;
      isListeningRef.current = false;
      detachAndClearRecognition(true);
      setIsListening(false);
    }
  }, [kiosk?.id, activeUmbrella?.umbrellaNumber, activeUmbrella?.activeSaleId, isComandaOpen]);

  const handleStartVoice = () => {
    if (isListeningRef.current) {
      handleStopVoice();
      return;
    }

    if (!isComandaOpen) {
      setErrorNotice('Abra a comanda no Guarda-Sol primeiro para poder pedir.');
      return;
    }
    if (!isAuthorizedDevice) {
      setErrorNotice(
        `Dispositivo não autorizado. Somente o celular cadastrado na comanda (${activeUmbrella.customerName || 'Titular'}) pode fazer pedidos.`
      );
      return;
    }
    if (menuHasLoadError) {
      setErrorNotice(MENU_LOAD_ERROR_VOICE_MESSAGE);
      return;
    }
    if (inStockItems.length === 0) {
      setErrorNotice(EMPTY_MENU_VOICE_MESSAGE);
      return;
    }

    setErrorNotice(null);
    setSuccessNotice(null);

    const SpeechRecognition =
      (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: any }).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      setErrorNotice('Reconhecimento de voz não suportado neste navegador. Utilize o cardápio por toque para pedir.');
      return;
    }

    detachAndClearRecognition(true);

    const sessionId = sessionIdRef.current + 1;
    sessionIdRef.current = sessionId;
    processedSessionIdRef.current = null;
    isStoppingRef.current = false;
    userStoppedRef.current = false;
    latestTranscriptRef.current = '';

    try {
      const recognition = new SpeechRecognition();
      recognition.lang = 'pt-BR';
      recognition.continuous = true;
      recognition.interimResults = true;

      recognitionRef.current = recognition;
      isListeningRef.current = true;
      setIsListening(true);
      setVoiceText('');

      recognition.onresult = (e: any) => {
        if (sessionId !== sessionIdRef.current || !isMountedRef.current) return;
        const transcript = collectSpeechRecognitionTranscript(e?.results);
        if (transcript) {
          latestTranscriptRef.current = transcript;
          setVoiceText(transcript);
        }
      };

      recognition.onerror = (event: any) => {
        if (sessionId !== sessionIdRef.current) return;
        const errType = event?.error;
        if (userStoppedRef.current || errType === 'aborted') {
          finalizeVoiceSession(sessionId, { fromManualStop: userStoppedRef.current });
          return;
        }
        let message = 'Não foi possível reconhecer o áudio. Tente falar novamente ou escolha pelo cardápio.';
        if (errType === 'not-allowed' || errType === 'service-not-allowed') {
          message = 'Permissão de microfone negada. Permita o microfone nas configurações do navegador ou use o cardápio por toque.';
        } else if (errType === 'no-speech') {
          message = 'Nenhuma fala foi detectada. Toque no microfone e tente falar novamente.';
        } else if (errType === 'network') {
          message = 'Erro de conexão ao processar áudio. Tente novamente ou use o cardápio por toque.';
        }
        finalizeVoiceSession(sessionId, { errorNoticeMessage: message });
      };

      recognition.onend = () => {
        if (sessionId !== sessionIdRef.current) return;
        // Nunca reinicia automaticamente após término ou parada solicitada pelo cliente
        finalizeVoiceSession(sessionId, { fromManualStop: userStoppedRef.current });
      };

      recognition.start();
    } catch {
      detachAndClearRecognition(true);
      isListeningRef.current = false;
      setIsListening(false);
      setErrorNotice('Não foi possível iniciar o microfone. Verifique as permissões do seu navegador.');
    }
  };

  const handleUpdateReviewQty = (tempId: string, delta: number) => {
    setVoiceReview((prev) => {
      if (!prev) return prev;
      const updated = prev.items.map((it) => {
        if (it.tempId === tempId) {
          const nextQty = it.quantity + delta;
          return { ...it, quantity: Math.max(1, nextQty) };
        }
        return it;
      });
      return { ...prev, items: updated };
    });
  };

  const handleRemoveReviewItem = (tempId: string) => {
    setVoiceReview((prev) => {
      if (!prev) return prev;
      return { ...prev, items: prev.items.filter((it) => it.tempId !== tempId) };
    });
  };

  const handleAddSuggestedToReview = (suggestedItem: MenuItem) => {
    setVoiceReview((prev) => {
      if (!prev) return prev;
      const newTempId = `review_sug_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const newItems = [
        ...prev.items,
        {
          tempId: newTempId,
          item: suggestedItem,
          quantity: 1,
          notes: '',
        },
      ];
      const updatedUnrecognized = prev.unrecognized
        .map((u) => ({
          ...u,
          suggestedItems: (u.suggestedItems || []).filter((s) => s.id !== suggestedItem.id),
        }))
        .filter((u) => (u.suggestedItems && u.suggestedItems.length > 0) || u.reason === 'esgotado' || u.reason === 'inexistente');

      return {
        ...prev,
        items: newItems,
        unrecognized: updatedUnrecognized,
      };
    });
  };

  const handleConfirmVoiceReviewToCart = () => {
    if (confirmingReviewRef.current) return;
    if (!voiceReview || voiceReview.items.length === 0) {
      setVoiceReview(null);
      return;
    }
    confirmingReviewRef.current = true;

    setCart((prev) => {
      const copy = { ...prev };
      for (const revItem of voiceReview.items) {
        const trimmedNotes = revItem.notes.trim().substring(0, 200);
        const qty = Math.max(1, revItem.quantity);

        // Se já existir no carrinho o mesmo produto com a mesma observação, soma quantidade
        const existingKey = Object.keys(copy).find(
          (k) => copy[k].item.id === revItem.item.id && (copy[k].notes || '').trim() === trimmedNotes
        );

        if (existingKey) {
          copy[existingKey] = {
            ...copy[existingKey],
            quantity: copy[existingKey].quantity + qty,
          };
        } else {
          const newCartId = `cart_voice_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
          copy[newCartId] = {
            id: newCartId,
            item: revItem.item,
            quantity: qty,
            notes: trimmedNotes,
          };
        }
      }
      return copy;
    });

    const totalAdded = voiceReview.items.reduce((acc, i) => acc + i.quantity, 0);
    setSuccessNotice(
      `${totalAdded} ${totalAdded === 1 ? 'item adicionado' : 'itens adicionados'} ao carrinho a partir da sua fala!`
    );
    setVoiceReview(null);
  };

  const handleSendOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    if (!isComandaOpen) {
      setErrorNotice('Abra a comanda do guarda-sol antes de enviar pedidos para a cozinha.');
      return;
    }
    // Regra de Integridade: Cliente não verificado não realiza pedidos
    if (!activeUmbrella.customerPhoneVerificationProof && !activeUmbrella.customerPhoneVerified) {
      setErrorNotice(
        'Verificação obrigatória: O telefone do cliente precisa estar verificado via código SMS/WhatsApp pelo servidor backend para enviar pedidos.'
      );
      return;
    }
    // Requirement 6: Block additional cellphones from ordering
    if (!isAuthorizedDevice) {
      setErrorNotice(
        `Bloqueio de segurança: Apenas o celular cadastrado na abertura da comanda (${activeUmbrella.customerName || 'Titular'}) possui permissão para efetuar pedidos.`
      );
      return;
    }
    if (activeUmbrella.billClosing?.status === 'cobrado_concluido') {
      setErrorNotice('Esta comanda já foi encerrada e paga. Não é permitido realizar novos pedidos.');
      return;
    }
    if (
      activeUmbrella.billClosing?.status === 'solicitado' ||
      activeUmbrella.billClosing?.status === 'aceito_em_deslocamento'
    ) {
      setErrorNotice(
        'Há um fechamento de conta em andamento para esta comanda. Cancele a solicitação de fechamento na aba Conta antes de enviar novos pedidos.'
      );
      return;
    }
    if (selectedCartItems.length === 0) {
      setErrorNotice('Selecione pelo menos um produto antes de enviar o pedido.');
      return;
    }

    setIsSubmitting(true);
    setErrorNotice(null);

    const itemsToSend = [...selectedCartItems];
    const succeededIds: string[] = [];
    const failedItems: { name: string; error?: string }[] = [];

    try {
      const batchPayloads = itemsToSend.map((cartEntry) => ({
        menuItemId: cartEntry.item.id,
        name: cartEntry.item.name,
        unitPrice: cartEntry.item.price,
        quantity: cartEntry.quantity,
        notes: cartEntry.notes ? cartEntry.notes.trim() : '',
        orderedBy: `Guarda-Sol #${activeUmbrella.umbrellaNumber}`,
        orderedVia: voiceText ? ('Voz' as const) : ('Teclado' as const),
        status: 'Aguardando Aceite' as const,
        estimatedMinutes: cartEntry.item.prepTimeMinutes,
      }));

      if (onPlaceOrderBatch) {
        const result = await onPlaceOrderBatch(batchPayloads);
        if (result === false) {
          failedItems.push({ name: itemsToSend[0]?.item.name || 'Pedido' });
        } else {
          for (const cartEntry of itemsToSend) {
            succeededIds.push(cartEntry.id);
          }
        }
      } else {
        // Envia os produtos para a cozinha na mesma comanda/guarda-sol com rastreabilidade de sucesso individual
        for (const cartEntry of itemsToSend) {
          const orderPayload = {
            menuItemId: cartEntry.item.id,
            name: cartEntry.item.name,
            unitPrice: cartEntry.item.price,
            quantity: cartEntry.quantity,
            notes: cartEntry.notes ? cartEntry.notes.trim() : '',
            orderedBy: `Guarda-Sol #${activeUmbrella.umbrellaNumber}`,
            orderedVia: voiceText ? ('Voz' as const) : ('Teclado' as const),
            status: 'Aguardando Aceite' as const,
            estimatedMinutes: cartEntry.item.prepTimeMinutes,
          };

          try {
            const result = await onPlaceOrder(orderPayload);
            if (result === false) {
              failedItems.push({ name: cartEntry.item.name });
              break;
            } else {
              succeededIds.push(cartEntry.id);
            }
          } catch (itemErr: any) {
            failedItems.push({ name: cartEntry.item.name, error: itemErr?.message });
            break;
          }
        }
      }

      // Remove do carrinho apenas os itens que tiveram sucesso comprovado
      if (succeededIds.length > 0) {
        setCart((prev) => {
          const copy = { ...prev };
          for (const id of succeededIds) {
            delete copy[id];
          }
          return copy;
        });
      }

      if (failedItems.length > 0) {
        if (succeededIds.length > 0) {
          setErrorNotice(
            `${succeededIds.length} item(ns) enviado(s) com sucesso. O item "${failedItems[0].name}" não pôde ser confirmado e continuou no carrinho para nova tentativa sem duplicidade.`
          );
        } else {
          setErrorNotice('Não foi possível confirmar o pedido no servidor. Seus itens continuam selecionados; tente novamente.');
        }
      } else {
        const totalSent = itemsToSend.reduce((acc, i) => acc + i.quantity, 0);
        setVoiceText('');
        setSuccessNotice(
          `Pedido enviado com sucesso para a cozinha! ${totalSent} ${totalSent === 1 ? 'item enviado' : 'itens enviados'}.`
        );

        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          try {
            navigator.vibrate([40, 60, 40]);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      setErrorNotice('Erro de conexão ao enviar o pedido. Seus itens selecionados foram preservados.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 pb-6">
      {/* Security Device Lockdown Banner (Requirement 6: Only the registered phone can place orders) */}
      {!isAuthorizedDevice && isComandaOpen && (
        <div className="bg-amber-50 border-2 border-amber-500 rounded-2xl p-4 text-amber-950 space-y-2">
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center shrink-0 shadow-xs">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs sm:text-sm font-black text-amber-950 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-amber-800" />
                <span>Bloqueio Antifraude: Celular Não Autorizado a Pedir</span>
              </div>
              <p className="text-xs text-amber-950 font-medium mt-1 leading-snug">
                Por segurança, <strong>apenas o celular cadastrado na abertura da comanda</strong> (
                <span className="font-bold">{activeUmbrella.customerName || 'Titular'}</span>
                ) possui permissão para efetuar pedidos.
              </p>
              <p className="text-xs text-amber-900 mt-1 font-semibold">
                Celulares adicionais ou acompanhantes no Guarda-Sol #{activeUmbrella.umbrellaNumber} estão bloqueados de efetuar pedidos na cozinha.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Comanda not open warning */}
      {!isComandaOpen && (
        <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 text-amber-950 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <div className="text-xs">
              <span className="font-black">Guarda-Sol #{activeUmbrella.umbrellaNumber} está livre.</span>
              <p className="text-xs font-medium text-amber-900">Abra a comanda no Guarda-Sol primeiro para habilitar pedidos.</p>
            </div>
          </div>
          {onNavigateToCheckIn && (
            <button
              type="button"
              onClick={onNavigateToCheckIn}
              className="min-h-[44px] px-3.5 py-2 bg-[#0284C7] text-white rounded-xl text-xs font-bold shrink-0 hover:bg-[#0369A1] transition-colors cursor-pointer"
            >
              Abrir Comanda
            </button>
          )}
        </div>
      )}

      {/* Category Filter for Available Menu Items */}
      <div className="bg-white rounded-2xl p-3 border-2 border-slate-200 shadow-xs space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <div className="flex items-center gap-1.5 text-slate-900 font-bold">
            <span>Cardápio Digital</span>
            <span className="text-slate-600">·</span>
            <span className="text-[#0369A1] font-mono font-black tabular-nums">
              {inStockItems.length} {inStockItems.length === 1 ? 'item disponível' : 'itens disponíveis'}
            </span>
          </div>
        </div>

        {/* Scrollable Category Filter */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setActiveCategory(cat)}
              className={`min-h-[44px] px-3.5 py-2 rounded-full text-xs font-bold whitespace-nowrap transition-colors cursor-pointer ${
                activeCategory === cat
                  ? 'bg-[#0284C7] text-white shadow-xs'
                  : 'bg-slate-100 text-slate-800 border border-slate-300 hover:bg-slate-200'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      </div>

      {/* Menu Cards Feed */}
      <div className="space-y-3">
        {menuHasLoadError ? (
          <div
            data-testid="menu-load-error-card"
            className="bg-white rounded-3xl p-6 border-2 border-red-200 text-center space-y-2 shadow-xs"
          >
            <div className="w-12 h-12 rounded-2xl bg-red-100 text-red-700 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6 stroke-[2]" />
            </div>
            <h3 className="text-sm font-black text-slate-950">Erro ao carregar cardápio</h3>
            <p className="text-xs font-medium text-slate-700 max-w-xs mx-auto leading-relaxed">
              {MENU_LOAD_ERROR_VOICE_MESSAGE}
            </p>
          </div>
        ) : safeMenu.length === 0 ? (
          <div className="bg-white rounded-3xl p-6 border-2 border-slate-200 text-center space-y-2 shadow-xs">
            <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-800 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-6 h-6 stroke-[1.75]" />
            </div>
            <h3 className="text-sm font-black text-slate-950">Cardápio em Preparação</h3>
            <p className="text-xs font-medium text-slate-700 max-w-xs mx-auto leading-relaxed">
              O quiosque está montando o cardápio oficial de hoje. Assim que os pratos e bebidas forem cadastrados, eles aparecerão aqui para você pedir.
            </p>
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="bg-white rounded-3xl p-6 border-2 border-slate-200 text-center space-y-1 shadow-xs">
            <p className="text-sm font-black text-slate-900">Nenhum produto disponível nesta categoria no momento.</p>
            <p className="text-xs font-medium text-slate-700">Tente selecionar outra categoria acima ou verifique novamente em instantes.</p>
          </div>
        ) : (
          visibleItems.map((item) => {
            const matchingEntries = Object.values(cart).filter((c) => c.item.id === item.id);
            const isSelected = matchingEntries.length > 0;
            const totalItemQty = matchingEntries.reduce((sum, c) => sum + c.quantity, 0);

            return (
              <div
                key={item.id}
                onClick={() => handleToggleProduct(item)}
                className={`rounded-2xl overflow-hidden border-2 shadow-xs transition-all active:scale-[0.99] flex cursor-pointer ${
                  isSelected ? 'border-[#0284C7] ring-2 ring-[#0284C7]/25 bg-sky-50' : 'border-slate-200 bg-white'
                }`}
              >
                <div className="w-28 h-28 shrink-0 bg-slate-100 overflow-hidden relative">
                  <ResilientImage
                    src={item.imageUrl}
                    alt={item.name}
                    className="w-full h-full object-cover"
                  />
                  {isSelected && (
                    <div className="absolute top-1.5 left-1.5 px-2 py-0.5 bg-[#0284C7] text-white rounded-full text-xs font-black shadow-xs">
                      {totalItemQty}x
                    </div>
                  )}
                </div>

                <div className="p-3 flex-1 flex flex-col justify-between min-w-0">
                  <div>
                    <div className="flex items-center justify-between text-xs font-bold text-slate-700 mb-0.5">
                      <span>{item.category}</span>
                      <span className="font-mono tabular-nums">~{item.prepTimeMinutes} min</span>
                    </div>
                    <h3 className="text-sm font-black text-slate-950 line-clamp-1">{item.name}</h3>
                    <p className="text-xs font-medium text-slate-700 line-clamp-2 mt-0.5">
                      {item.description}
                    </p>
                  </div>

                  <div className="flex items-center justify-between pt-2 gap-2">
                    <span className="text-sm font-black font-mono tabular-nums text-slate-950">
                      R$ {item.price.toFixed(2).replace('.', ',')}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleOpenAddModal(item);
                      }}
                      className={`min-h-[44px] px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1 transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-[#0284C7] text-white shadow-xs font-black'
                          : 'bg-slate-100 border border-slate-300 text-slate-900 hover:bg-slate-200 font-bold'
                      }`}
                    >
                      {isSelected ? <Check className="w-4 h-4 stroke-[2.5]" /> : <Plus className="w-4 h-4" />}
                      <span>{isSelected ? '+ Adicionar mais' : 'Adicionar'}</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Barra de Pedido & Seleção Múltipla com Resumo e Envio Único */}
      <div className="bg-white rounded-3xl p-4 border-2 border-slate-200 shadow-md space-y-3">
        {/* Ativação Rápida de Voz */}
        <div
          className={`p-3 rounded-2xl border-2 space-y-2.5 ${
            isListening
              ? 'sticky bottom-2 z-30 bg-red-50 border-red-300 shadow-lg'
              : 'bg-sky-50 border-sky-200'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <span className="text-sm font-black text-slate-950 block">
                {isListening ? 'Ouvindo...' : 'Pedir por Voz ou Toque'}
              </span>
              <span className="text-xs font-semibold text-slate-700 break-words block">
                {isListening
                  ? voiceText || 'Pode falar seu pedido...'
                  : menuHasLoadError
                  ? 'Não foi possível carregar o cardápio agora'
                  : inStockItems.length === 0
                  ? 'Nenhum produto disponível no momento'
                  : voiceText ||
                    (selectedCartItems.length > 0
                      ? `${selectedCartItems.length} prato(s) no pedido`
                      : 'Selecione ou fale pratos')}
              </span>
            </div>

            <button
              type="button"
              data-testid="voice-mic-btn"
              onClick={isListening ? handleStopVoice : handleStartVoice}
              disabled={!isAuthorizedDevice}
              aria-label={isListening ? 'Parar microfone' : 'Falar pedido'}
              aria-pressed={isListening}
              className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 shadow-md transition-all active:scale-95 ${
                !isAuthorizedDevice
                  ? 'bg-slate-200 text-slate-700 border border-slate-300 cursor-not-allowed'
                  : isListening
                  ? 'bg-red-600 hover:bg-red-700 text-white animate-pulse cursor-pointer'
                  : 'bg-sky-600 hover:bg-sky-500 text-white cursor-pointer'
              }`}
              title={isListening ? 'Parar microfone' : 'Falar pedido'}
            >
              {isListening ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>
          </div>

          {isListening && (
            <button
              type="button"
              data-testid="stop-voice-btn"
              onClick={handleStopVoice}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-black flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition-colors cursor-pointer"
            >
              <MicOff className="w-4 h-4 shrink-0" />
              <span>Parar microfone</span>
            </button>
          )}
        </div>



        {/* RESUMO DOS ITENS SELECIONADOS (Permite ajustar quantidades de cada item) */}
        {selectedCartItems.length > 0 ? (
          <div className="space-y-2.5 pt-3 border-t-2 border-slate-200">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <ShoppingBag className="w-4 h-4 text-[#0284C7] shrink-0" />
                <span>Itens Selecionados ({selectedCartItems.length})</span>
              </span>
              <button
                type="button"
                onClick={() => setCart({})}
                className="min-h-[44px] px-3 rounded-xl text-xs text-slate-700 hover:text-rose-800 hover:bg-rose-50 font-bold border border-slate-300 transition-colors cursor-pointer"
              >
                Limpar seleção
              </button>
            </div>

            <div className="divide-y divide-slate-200 max-h-72 overflow-y-auto no-scrollbar">
              {selectedCartItems.map((cartEntry) => (
                <div key={cartEntry.id} className="py-3 flex items-start justify-between gap-2.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <span className="text-sm font-bold text-slate-950 block break-words leading-snug">{cartEntry.item.name}</span>
                    <span className="text-xs text-slate-700 font-mono font-semibold block mt-0.5">
                      R$ {cartEntry.item.price.toFixed(2).replace('.', ',')} cada
                    </span>
                    {cartEntry.notes ? (
                      <div className="mt-1.5 flex items-start gap-1.5 p-2 bg-amber-50 rounded-xl border-2 border-amber-300 text-amber-950 text-xs">
                        <MessageSquare className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                        <span className="break-words italic font-semibold">"{cartEntry.notes}"</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleOpenEditModal(cartEntry)}
                        className="min-h-[44px] px-2.5 mt-1.5 rounded-xl text-xs text-sky-800 hover:text-sky-950 bg-sky-50 border border-sky-300 font-bold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Pencil className="w-3.5 h-3.5 shrink-0" />
                        <span>Adicionar observação</span>
                      </button>
                    )}
                  </div>

                  {/* Controles de Quantidade e Ações */}
                  <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                    {cartEntry.notes && (
                      <button
                        type="button"
                        onClick={() => handleOpenEditModal(cartEntry)}
                        className="w-11 h-11 rounded-xl text-slate-700 hover:text-sky-800 bg-slate-100 hover:bg-sky-50 border border-slate-300 flex items-center justify-center transition-colors cursor-pointer"
                        title="Editar observação"
                        aria-label="Editar observação"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                    )}

                    <div className="flex items-center border-2 border-slate-300 rounded-xl bg-slate-50">
                      <button
                        type="button"
                        onClick={() => handleUpdateQuantity(cartEntry.id, -1)}
                        className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                        title="Diminuir"
                        aria-label="Diminuir quantidade"
                      >
                        -
                      </button>
                      <span className="w-7 text-center text-sm font-mono font-black text-slate-950">
                        {cartEntry.quantity}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleUpdateQuantity(cartEntry.id, 1)}
                        className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                        title="Aumentar"
                        aria-label="Aumentar quantidade"
                      >
                        +
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleRemoveItem(cartEntry.id)}
                      className="w-11 h-11 rounded-xl text-rose-700 hover:text-rose-900 bg-rose-50 hover:bg-rose-100 border border-rose-300 flex items-center justify-center transition-colors cursor-pointer"
                      title="Remover produto da seleção"
                      aria-label="Remover produto da seleção"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="p-3.5 bg-slate-50 rounded-2xl border-2 border-dashed border-slate-300 text-center text-slate-700 text-xs font-medium">
            Nenhum produto selecionado. Toque em <strong>+ Adicionar</strong> nos pratos acima para adicionar ao seu pedido.
          </div>
        )}

        {/* Formulário de Envio Único com Resumo e Total */}
        <form onSubmit={handleSendOrder} className="space-y-3 pt-3 border-t-2 border-slate-200">
          <div className="flex items-center justify-between gap-2">
            <div>
              <span className="text-xs text-slate-700 block uppercase tracking-wider font-bold">
                Itens selecionados
              </span>
              <span className="text-sm font-bold text-slate-900">
                {totalSelectedCount} {totalSelectedCount === 1 ? 'unidade' : 'unidades'} ({selectedCartItems.length} {selectedCartItems.length === 1 ? 'produto' : 'produtos'})
              </span>
            </div>

            <div className="text-right">
              <span className="text-xs text-slate-700 block uppercase tracking-wider font-bold">
                Valor Total
              </span>
              <span className="text-xl font-black font-mono tabular-nums text-slate-950">
                R$ {totalSelectedPrice.toFixed(2).replace('.', ',')}
              </span>
            </div>
          </div>

          <button
            type="submit"
            disabled={selectedCartItems.length === 0 || isSubmitting}
            className={`w-full min-h-[52px] text-sm font-bold rounded-2xl transition-all flex items-center justify-center gap-2 shadow-md active:scale-[0.98] ${
              selectedCartItems.length > 0 && !isSubmitting
                ? 'bg-slate-900 hover:bg-slate-800 text-white cursor-pointer'
                : 'bg-slate-200 text-slate-700 border-2 border-slate-300 cursor-not-allowed shadow-none'
            }`}
          >
            {isSubmitting ? (
              <>
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>Enviando Pedidos para a Cozinha...</span>
              </>
            ) : (
              <>
                <Send className={`w-4 h-4 ${selectedCartItems.length > 0 ? 'text-sky-300' : 'text-slate-600'}`} />
                <span>
                  {selectedCartItems.length === 0
                    ? 'Selecione produtos para enviar'
                    : `Enviar Pedido para Cozinha (${totalSelectedCount} ${totalSelectedCount === 1 ? 'item' : 'itens'} · R$ ${totalSelectedPrice.toFixed(2).replace('.', ',')})`}
                </span>
              </>
            )}
          </button>
        </form>

        {errorNotice && (
          <div className="p-3 bg-red-50 border-2 border-red-300 text-red-900 text-xs font-bold rounded-xl flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-red-700 shrink-0" />
            <span>{errorNotice}</span>
          </div>
        )}

        {successNotice && (
          <div className="p-3 bg-emerald-50 border-2 border-emerald-300 text-emerald-950 text-xs font-bold rounded-xl flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span>{successNotice}</span>
          </div>
        )}
      </div>

      {/* MODAL DE OBSERVAÇÃO DO ITEM DO CARDÁPIO (OPCIONAL - LIMITE 200 CARACTERES) */}
      {itemModal.isOpen && itemModal.item && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in">
          <div className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden border-2 border-slate-300 flex flex-col max-h-[90vh]">
            {/* Cabeçalho do Modal */}
            <div className="p-4 bg-slate-50 border-b-2 border-slate-200 flex items-center justify-between shrink-0 gap-2">
              <div className="min-w-0 flex-1 pr-2">
                <span className="text-xs font-bold uppercase tracking-wider text-sky-800 block">
                  {itemModal.cartItemId ? 'Editar Item do Pedido' : 'Personalizar Item'}
                </span>
                <h3 className="text-base font-black text-slate-950 break-words">
                  {itemModal.item.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setItemModal({ isOpen: false, item: null, quantity: 1, notes: '' })}
                className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 flex items-center justify-center text-slate-900 transition-colors shrink-0 cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Conteúdo do Modal com Imagem Compacta, Preço e Campo de Observação */}
            <form onSubmit={handleSaveModalItem} className="p-4 overflow-y-auto space-y-4">
              <div className="flex items-center gap-3 p-2.5 bg-slate-50 rounded-2xl border-2 border-slate-200">
                <div className="w-16 h-16 rounded-xl bg-slate-200 overflow-hidden shrink-0">
                  <ResilientImage
                    src={itemModal.item.imageUrl}
                    alt={itemModal.item.name}
                    className="w-full h-full object-cover"
                  />
                </div>
                <div className="flex-1 min-w-0">
                  <span className="text-xs font-semibold text-slate-700 block break-words">{itemModal.item.category}</span>
                  <span className="text-base font-black font-mono text-slate-950 block">
                    R$ {itemModal.item.price.toFixed(2).replace('.', ',')}
                  </span>
                  <span className="text-xs font-medium text-slate-700 block mt-0.5">
                    Preparo estimado: ~{itemModal.item.prepTimeMinutes} min
                  </span>
                </div>
              </div>

              {/* Seletor de Quantidade para este item */}
              <div className="flex items-center justify-between p-3 bg-white rounded-2xl border-2 border-slate-300">
                <span className="text-sm font-bold text-slate-900">Quantidade:</span>
                <div className="flex items-center border-2 border-slate-300 rounded-xl bg-slate-50">
                  <button
                    type="button"
                    onClick={() => setItemModal((prev) => ({ ...prev, quantity: Math.max(1, prev.quantity - 1) }))}
                    className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                    title="Diminuir quantidade"
                    aria-label="Diminuir quantidade"
                  >
                    -
                  </button>
                  <span className="w-10 text-center text-base font-mono font-black text-slate-950">
                    {itemModal.quantity}
                  </span>
                  <button
                    type="button"
                    onClick={() => setItemModal((prev) => ({ ...prev, quantity: prev.quantity + 1 }))}
                    className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                    title="Aumentar quantidade"
                    aria-label="Aumentar quantidade"
                  >
                    +
                  </button>
                </div>
              </div>

              {/* Campo de Observação do Item (Opcional) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="item-notes-input" className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <MessageSquare className="w-4 h-4 text-sky-700" />
                    <span>Observações do item (opcional)</span>
                  </label>
                  <span
                    className={`text-xs font-mono font-bold ${
                      itemModal.notes.length >= 190
                        ? 'text-rose-700'
                        : itemModal.notes.length > 150
                        ? 'text-amber-700'
                        : 'text-slate-700'
                    }`}
                  >
                    {itemModal.notes.length}/200
                  </span>
                </div>

                <div className="relative">
                  <textarea
                    id="item-notes-input"
                    rows={3}
                    maxLength={200}
                    value={itemModal.notes}
                    onChange={(e) => setItemModal((prev) => ({ ...prev, notes: e.target.value }))}
                    placeholder="Ex.: sem açúcar, sem cebola, molho separado..."
                    className="w-full text-sm font-medium bg-white border-2 border-slate-300 focus:border-sky-600 focus:outline-none rounded-xl p-3 text-slate-950 placeholder:text-slate-500 transition-all resize-none"
                  />
                </div>
                <p className="text-xs text-slate-700 font-medium">
                  Instruções específicas para a cozinha no preparo deste produto.
                </p>
              </div>

              {/* Botão de Adição / Atualização */}
              <div className="pt-2">
                <button
                  type="submit"
                  className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-sky-700 hover:bg-sky-600 text-white font-black text-sm flex items-center justify-center gap-2 shadow-md active:scale-[0.98] transition-all cursor-pointer"
                >
                  <Check className="w-4 h-4 stroke-[2.5]" />
                  <span>
                    {itemModal.cartItemId
                      ? 'Salvar Alterações do Item'
                      : `Adicionar ao Pedido · R$ ${(itemModal.item.price * itemModal.quantity).toFixed(2).replace('.', ',')}`}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL DE REVISÃO DO PEDIDO POR VOZ (MÚLTIPLOS ITENS E SUGESTÕES) */}
      {voiceReview && voiceReview.isOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-fade-in">
          <div className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden border-2 border-slate-300 flex flex-col max-h-[90vh]">
            {/* Cabeçalho do Modal de Revisão */}
            <div className="p-4 bg-sky-50 border-b-2 border-sky-200 flex items-center justify-between shrink-0 gap-2">
              <div className="flex items-center gap-2.5 min-w-0 flex-1 pr-2">
                <div className="w-10 h-10 rounded-2xl bg-sky-700 text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Mic className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-black text-slate-950 break-words">Revisão do Pedido por Voz</h3>
                  <p className="text-xs font-medium text-slate-700 break-words">Confira os itens antes de adicionar ao pedido</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setVoiceReview(null)}
                className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 flex items-center justify-center text-slate-900 transition-colors shrink-0 cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Conteúdo com scroll */}
            <div className="p-4 overflow-y-auto space-y-4">
              {/* Citação da transcrição falada */}
              <div className="p-3 bg-slate-50 rounded-2xl border-2 border-slate-200 text-xs">
                <span className="text-xs text-slate-700 uppercase font-bold tracking-wider block">Você falou:</span>
                <p className="text-sm text-slate-950 italic mt-0.5 font-semibold leading-snug break-words">"{voiceReview.transcript}"</p>
              </div>

              {/* Itens Reconhecidos com Sucesso */}
              {voiceReview.items.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                      <span>Produtos Reconhecidos ({voiceReview.items.length})</span>
                    </span>
                    <span className="text-xs font-bold text-slate-800 font-mono">
                      Subtotal: R${' '}
                      {voiceReview.items
                        .reduce((sum, it) => sum + it.item.price * it.quantity, 0)
                        .toFixed(2)
                        .replace('.', ',')}
                    </span>
                  </div>

                  <div className="divide-y divide-slate-200 border-2 border-slate-200 rounded-2xl bg-white overflow-hidden">
                    {voiceReview.items.map((rev) => (
                      <div key={rev.tempId} className="p-3 space-y-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <span className="text-sm font-bold text-slate-950 block break-words">{rev.item.name}</span>
                            <span className="text-xs font-semibold text-slate-700 font-mono">
                              R$ {rev.item.price.toFixed(2).replace('.', ',')} cada
                            </span>
                          </div>

                          {/* Controles de quantidade e exclusão */}
                          <div className="flex items-center gap-1.5 shrink-0">
                            <div className="flex items-center border-2 border-slate-300 rounded-xl bg-slate-50">
                              <button
                                type="button"
                                onClick={() => handleUpdateReviewQty(rev.tempId, -1)}
                                className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                                title="Diminuir"
                                aria-label="Diminuir quantidade"
                              >
                                -
                              </button>
                              <span className="w-7 text-center text-sm font-mono font-black text-slate-950">
                                {rev.quantity}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleUpdateReviewQty(rev.tempId, 1)}
                                className="w-11 h-11 flex items-center justify-center text-base font-black text-slate-900 active:scale-90 cursor-pointer"
                                title="Aumentar"
                                aria-label="Aumentar quantidade"
                              >
                                +
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleRemoveReviewItem(rev.tempId)}
                              className="w-11 h-11 rounded-xl text-rose-700 hover:text-rose-900 bg-rose-50 hover:bg-rose-100 border border-rose-300 flex items-center justify-center transition-colors cursor-pointer"
                              title="Remover produto da revisão"
                              aria-label="Remover produto da revisão"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        {/* Observação individual do produto */}
                        {rev.notes ? (
                          <div className="flex items-center justify-between gap-2 p-2 bg-amber-50 rounded-xl border-2 border-amber-300 text-xs text-amber-950">
                            <div className="flex items-start gap-1.5 min-w-0 flex-1 pr-1">
                              <MessageSquare className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                              <span className="italic font-semibold break-words">"{rev.notes}"</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => setEditingReviewItemNotes({ tempId: rev.tempId, itemName: rev.item.name, notes: rev.notes })}
                              className="min-h-[44px] px-3 rounded-lg bg-amber-100 text-amber-950 hover:bg-amber-200 text-xs font-bold shrink-0 border border-amber-400 cursor-pointer"
                            >
                              Editar
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setEditingReviewItemNotes({ tempId: rev.tempId, itemName: rev.item.name, notes: '' })}
                            className="min-h-[44px] px-3 rounded-xl text-xs text-sky-800 hover:text-sky-950 bg-sky-50 border border-sky-300 font-bold inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                            <span>+ Adicionar observação de preparo</span>
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="p-4 bg-amber-50 rounded-2xl border-2 border-amber-300 text-center space-y-1.5">
                  <AlertTriangle className="w-6 h-6 text-amber-700 mx-auto stroke-[2]" />
                  <p className="text-sm font-bold text-amber-950">Nenhum produto foi reconhecido</p>
                  <p className="text-xs font-medium text-amber-900">
                    Não encontramos produtos correspondentes disponíveis no cardápio deste quiosque.
                  </p>
                </div>
              )}

              {/* Avisos de Trechos Não Encontrados ou Esgotados */}
              {voiceReview.unrecognized.length > 0 && (
                <div className="space-y-2">
                  <span className="text-sm font-bold text-amber-950 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-amber-700" />
                    <span>Avisos do Cardápio</span>
                  </span>

                  <div className="space-y-2">
                    {voiceReview.unrecognized.map((unrec, idx) => (
                      <div key={idx} className="p-3 bg-amber-50 rounded-2xl border-2 border-amber-300 text-xs text-amber-950 space-y-2">
                        {unrec.reason === 'esgotado' && unrec.item ? (
                          <p className="text-xs font-medium leading-snug">
                            ⚠️ O produto <strong>"{unrec.item.name}"</strong> está esgotado na cozinha no momento.
                          </p>
                        ) : (
                          <p className="text-xs font-medium leading-snug">
                            ⚠️ O item <strong>"{unrec.rawText}"</strong> não foi encontrado no cardápio deste quiosque.
                          </p>
                        )}

                        {/* Sugestões de produtos semelhantes, permitindo inclusão manual */}
                        {unrec.suggestedItems && unrec.suggestedItems.length > 0 && (
                          <div className="pt-2 border-t border-amber-300">
                            <span className="text-xs text-amber-950 block mb-2 font-bold">
                              Você quis dizer algum destes? (Toque para incluir)
                            </span>
                            <div className="flex flex-wrap gap-2">
                              {unrec.suggestedItems.map((sug) => (
                                <button
                                  key={sug.id}
                                  type="button"
                                  onClick={() => handleAddSuggestedToReview(sug)}
                                  className="min-h-[44px] px-3 py-2 bg-white hover:bg-amber-100 border-2 border-amber-400 rounded-xl text-xs font-bold text-amber-950 flex items-center gap-1.5 transition-colors cursor-pointer"
                                >
                                  <Plus className="w-4 h-4 text-emerald-700 shrink-0" />
                                  <span>{sug.name} (R$ {sug.price.toFixed(2).replace('.', ',')})</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Rodapé com Ações do Modal */}
            <div className="p-4 border-t-2 border-slate-200 bg-slate-50 space-y-2 shrink-0">
              {voiceReview.items.length > 0 && (
                <button
                  type="button"
                  onClick={handleConfirmVoiceReviewToCart}
                  className="w-full min-h-[48px] py-3 px-4 bg-sky-700 hover:bg-sky-600 text-white rounded-2xl text-sm font-black flex items-center justify-center gap-2 shadow-md active:scale-[0.98] transition-all cursor-pointer"
                >
                  <Check className="w-4 h-4 stroke-[2.5]" />
                  <span>
                    Adicionar {voiceReview.items.reduce((acc, i) => acc + i.quantity, 0)}{' '}
                    {voiceReview.items.reduce((acc, i) => acc + i.quantity, 0) === 1 ? 'item' : 'itens'} ao Pedido
                  </span>
                </button>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setVoiceReview(null);
                    handleStartVoice();
                  }}
                  className="flex-1 min-h-[44px] py-2.5 px-3 bg-white hover:bg-slate-100 border-2 border-slate-300 rounded-xl text-sm font-bold text-slate-800 flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4 text-sky-700" />
                  <span>Falar Novamente</span>
                </button>
                <button
                  type="button"
                  onClick={() => setVoiceReview(null)}
                  className="min-h-[44px] py-2.5 px-4 bg-slate-200 hover:bg-slate-300 rounded-xl text-sm font-bold text-slate-900 transition-colors cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MINI-MODAL PARA EDITAR OBSERVAÇÃO DENTRO DA REVISÃO DE VOZ */}
      {editingReviewItemNotes && (
        <div className="fixed inset-0 z-60 bg-slate-950/80 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-3xl max-w-xs w-full p-4 space-y-3 shadow-2xl border-2 border-slate-300">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex-1 pr-2">
                <span className="text-xs font-bold uppercase tracking-wider text-sky-800 block">Observação</span>
                <span className="text-sm font-black text-slate-950 break-words block">
                  {editingReviewItemNotes.itemName}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditingReviewItemNotes(null)}
                className="w-11 h-11 rounded-full bg-slate-200 hover:bg-slate-300 flex items-center justify-center text-slate-900 transition-colors shrink-0 cursor-pointer"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <textarea
              rows={3}
              maxLength={200}
              value={editingReviewItemNotes.notes}
              onChange={(e) =>
                setEditingReviewItemNotes((prev) => (prev ? { ...prev, notes: e.target.value } : null))
              }
              placeholder="Ex.: sem açúcar, pouco gelo, bem passada..."
              className="w-full text-sm font-medium bg-white border-2 border-slate-300 focus:border-sky-600 focus:outline-none rounded-xl p-2.5 resize-none text-slate-950 placeholder:text-slate-500"
            />

            <div className="flex items-center justify-between text-xs font-semibold text-slate-700">
              <span>Instrução para a cozinha</span>
              <span className="font-mono font-bold">{editingReviewItemNotes.notes.length}/200</span>
            </div>

            <button
              type="button"
              onClick={() => {
                if (editingReviewItemNotes) {
                  const targetId = editingReviewItemNotes.tempId;
                  const finalNotes = editingReviewItemNotes.notes.trim();
                  setVoiceReview((prev) => {
                    if (!prev) return prev;
                    return {
                      ...prev,
                      items: prev.items.map((it) => (it.tempId === targetId ? { ...it, notes: finalNotes } : it)),
                    };
                  });
                  setEditingReviewItemNotes(null);
                }
              }}
              className="w-full min-h-[48px] py-2.5 bg-sky-700 hover:bg-sky-600 text-white rounded-xl text-sm font-bold transition-colors cursor-pointer"
            >
              Salvar Observação
            </button>
          </div>
        </div>
      )}

    </div>
  );
});
