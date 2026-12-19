import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  ArrowLeft,
  Search,
  Umbrella,
  ChevronRight,
  ChevronLeft,
  Users,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Receipt,
  User,
} from 'lucide-react';
import { KioskProfile, UmbrellaSession } from '../../data/kiosksData';

interface KioskComandasListScreenProps {
  activeKiosk: KioskProfile;
  onBack: () => void;
  onSelectUmbrellaDetails: (umbrellaNumber: number) => void;
}

export const KioskComandasListScreen: React.FC<KioskComandasListScreenProps> = ({
  activeKiosk,
  onBack,
  onSelectUmbrellaDetails,
}) => {
  const [filterMode, setFilterMode] = useState<'todas' | 'ocupadas' | 'livres' | 'fechando'>('todas');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  // Ref e cálculo dinâmico para distribuir a lista vertical em 1 coluna ocupando toda a altura
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [itemsPerPage, setItemsPerPage] = useState(5);

  useEffect(() => {
    const updateItemsPerPage = () => {
      if (!listContainerRef.current) return;
      const height = listContainerRef.current.clientHeight;

      // Estimativa da altura confortável de um cartão na lista vertical em 1 coluna (~74px com espaçamento)
      const estimatedRowHeight = 74;
      const calculatedCount = Math.max(3, Math.floor((height + 8) / estimatedRowHeight));

      setItemsPerPage(calculatedCount);
    };

    updateItemsPerPage();

    const observer = new ResizeObserver(() => {
      updateItemsPerPage();
    });

    if (listContainerRef.current) {
      observer.observe(listContainerRef.current);
    }

    window.addEventListener('resize', updateItemsPerPage);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updateItemsPerPage);
    };
  }, []);

  const umbrellas = Array.isArray(activeKiosk?.umbrellas)
    ? activeKiosk.umbrellas
    : [];

  const orders = Array.isArray(activeKiosk?.orders)
    ? activeKiosk.orders
    : [];

  // Filter & Sort umbrellas numerically
  const filteredUmbrellas = useMemo(() => {
    const list = umbrellas.filter((u) => {
      if (!u) return false;
      // Status Filter
      if (filterMode === 'ocupadas' && u.status === 'Livre') return false;
      if (filterMode === 'livres' && u.status !== 'Livre') return false;
      if (filterMode === 'fechando' && !u.billClosing) return false;

      // Search Query
      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase();
        const matchNum = String(u.umbrellaNumber || '').includes(q);
        const matchName = String(u.customerName || '').toLowerCase().includes(q);
        const matchPhone = String(u.customerPhone || '').toLowerCase().includes(q);
        return matchNum || matchName || matchPhone;
      }

      return true;
    });

    // Ordenação numérica crescente real (ex: 2, 5, 8, 10)
    return list.sort((a, b) => {
      const numA = typeof a.umbrellaNumber === 'number' ? a.umbrellaNumber : parseInt(String(a.umbrellaNumber || '0'), 10) || 0;
      const numB = typeof b.umbrellaNumber === 'number' ? b.umbrellaNumber : parseInt(String(b.umbrellaNumber || '0'), 10) || 0;
      return numA - numB;
    });
  }, [umbrellas, filterMode, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filteredUmbrellas.length / itemsPerPage));
  const currentPage = Math.min(page, totalPages);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentItems = filteredUmbrellas.slice(startIndex, startIndex + itemsPerPage);

  // Helper to calculate total for an umbrella safely
  const getUmbrellaSubtotal = (u: UmbrellaSession) => {
    if (!u) return 0;
    try {
      const matchingOrders = orders.filter(
        (o) =>
          o &&
          (!o.umbrellaNumber || o.umbrellaNumber === u.umbrellaNumber || String(o.orderedBy || '').includes(`#${u.umbrellaNumber}`)) &&
          o.status !== 'Negado · Produto Acabou'
      );
      return matchingOrders.reduce((sum, o) => sum + (Number(o.unitPrice) || 0) * (Number(o.quantity) || 0), 0);
    } catch {
      return 0;
    }
  };

  const getUmbrellaOrdersCount = (u: UmbrellaSession) => {
    if (!u) return 0;
    try {
      return orders.filter(
        (o) =>
          o &&
          (!o.umbrellaNumber || o.umbrellaNumber === u.umbrellaNumber || String(o.orderedBy || '').includes(`#${u.umbrellaNumber}`)) &&
          o.status !== 'Negado · Produto Acabou'
      ).length;
    } catch {
      return 0;
    }
  };

  return (
    <div className="w-full h-full flex flex-col justify-between p-3 sm:p-4 bg-slate-100 text-slate-900 overflow-hidden select-none">
      {/* 1. CABEÇALHO & BUSCA (FIXO, SEM ROLAGEM) */}
      <div className="shrink-0 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-slate-200 border-2 border-slate-300 text-sm font-bold text-slate-900 active:scale-95 transition-all cursor-pointer shadow-2xs min-h-[44px]"
          >
            <ArrowLeft className="w-4 h-4 text-slate-900" />
            <span>Voltar ao Painel</span>
          </button>

          <div className="text-right">
            <span className="text-xs font-black text-slate-800 uppercase tracking-wider">
              {filteredUmbrellas.length} Guarda-sol(is)
            </span>
          </div>
        </div>

        {/* Campo de Busca Rápido */}
        <div className="relative">
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
            placeholder="Buscar por nº do guarda-sol ou cliente..."
            className="w-full min-h-[44px] pl-10 pr-3 py-2.5 text-sm bg-white border-2 border-slate-300 rounded-xl text-slate-950 font-bold focus:outline-none focus:border-sky-700 placeholder:text-slate-600 shadow-2xs"
          />
          <Search className="w-4 h-4 text-slate-700 absolute left-3.5 top-3.5" />
        </div>

        {/* Filtros em Pílulas Compactas de Alto Contraste */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-bold">
          <button
            type="button"
            onClick={() => {
              setFilterMode('todas');
              setPage(1);
            }}
            className={`min-h-[44px] py-2 px-2 rounded-xl text-center transition-all cursor-pointer ${
              filterMode === 'todas'
                ? 'bg-slate-950 text-white font-black shadow-xs border-2 border-slate-950'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Todas
          </button>
          <button
            type="button"
            onClick={() => {
              setFilterMode('ocupadas');
              setPage(1);
            }}
            className={`min-h-[44px] py-2 px-2 rounded-xl text-center transition-all cursor-pointer ${
              filterMode === 'ocupadas'
                ? 'bg-sky-700 text-white font-black shadow-xs border-2 border-sky-800'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Ocupadas
          </button>
          <button
            type="button"
            onClick={() => {
              setFilterMode('fechando');
              setPage(1);
            }}
            className={`min-h-[44px] py-2 px-2 rounded-xl text-center transition-all cursor-pointer ${
              filterMode === 'fechando'
                ? 'bg-amber-500 text-slate-950 font-black shadow-xs border-2 border-amber-700'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Fechando
          </button>
          <button
            type="button"
            onClick={() => {
              setFilterMode('livres');
              setPage(1);
            }}
            className={`min-h-[44px] py-2 px-2 rounded-xl text-center transition-all cursor-pointer ${
              filterMode === 'livres'
                ? 'bg-emerald-700 text-white font-black shadow-xs border-2 border-emerald-800'
                : 'bg-white text-slate-900 border-2 border-slate-300 hover:bg-slate-200'
            }`}
          >
            Livres
          </button>
        </div>
      </div>

      {/* 2. LISTA VERTICAL DE COLUNA ÚNICA (LARGURA TOTAL 100% E ALTURA AJUSTADA DINAMICAMENTE) */}
      <div
        ref={listContainerRef}
        className="flex-1 my-2.5 min-h-0 flex flex-col justify-start space-y-2.5 overflow-y-auto no-scrollbar"
      >
        {filteredUmbrellas.length === 0 ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center rounded-2xl bg-white border-2 border-dashed border-slate-300 text-slate-700">
            <Umbrella className="w-10 h-10 text-slate-500 stroke-1.5 mb-1.5" />
            <p className="text-sm font-bold text-slate-900">Nenhum guarda-sol encontrado</p>
            <p className="text-xs font-medium text-slate-700">Tente ajustar a busca ou o filtro.</p>
          </div>
        ) : (
          currentItems.map((u) => {
            if (!u) return null;
            const isFree = u.status === 'Livre';
            const isClosing = Boolean(u.billClosing);
            const subtotal = getUmbrellaSubtotal(u);
            const ordersCount = getUmbrellaOrdersCount(u);

            return (
              <div
                key={`umbrella-${u.umbrellaNumber}`}
                onClick={() => onSelectUmbrellaDetails(u.umbrellaNumber)}
                className={`w-full p-3 rounded-2xl border-2 transition-all flex items-center justify-between gap-3 shadow-2xs cursor-pointer active:scale-[0.99] select-none shrink-0 min-h-[68px] ${
                  isClosing
                    ? 'bg-amber-100 border-amber-500 hover:border-amber-600'
                    : isFree
                    ? 'bg-white border-slate-300 hover:border-slate-400'
                    : 'bg-white border-sky-500 hover:border-sky-600'
                }`}
              >
                {/* Esquerda: Número Grande em Destaque + Detalhes */}
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div
                    className={`w-12 h-12 rounded-xl font-mono font-black text-base sm:text-lg flex items-center justify-center shrink-0 shadow-2xs ${
                      isClosing
                        ? 'bg-amber-500 text-slate-950 animate-pulse'
                        : isFree
                        ? 'bg-slate-200 text-slate-800 border-2 border-slate-300'
                        : 'bg-sky-700 text-white'
                    }`}
                  >
                    #{u.umbrellaNumber}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-sm font-black text-slate-950 break-words">
                        {isFree ? 'Guarda-sol Disponível' : u.customerName || 'Cliente'}
                      </span>
                      {isClosing && (
                        <span className="px-2 py-0.5 bg-amber-300 border border-amber-500 text-slate-950 rounded text-xs font-black uppercase tracking-tight shrink-0">
                          FECHANDO
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 text-xs text-slate-700 mt-0.5">
                      {isFree ? (
                        <span className="text-emerald-800 font-bold">Liberado para novos clientes</span>
                      ) : (
                        <>
                          <span className="font-bold">{ordersCount} ped.</span>
                          <span>·</span>
                          <span className="font-mono font-black text-slate-950 text-sm">
                            R$ {subtotal.toFixed(2).replace('.', ',')}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Direita: Botão de Detalhes com Área de Toque */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectUmbrellaDetails(u.umbrellaNumber);
                  }}
                  className="min-h-[44px] px-3.5 py-2 bg-slate-950 hover:bg-slate-800 text-white text-xs font-bold rounded-xl flex items-center gap-1 shrink-0 transition-colors shadow-2xs active:scale-95 cursor-pointer"
                >
                  <span>Detalhes</span>
                  <ChevronRight className="w-4 h-4 text-sky-300" />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* 3. RODAPÉ COM PAGINAÇÃO & VOLTAR (FIXO, SEM ROLAGEM) */}
      <div className="shrink-0 pt-2 border-t-2 border-slate-200 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3.5 bg-white hover:bg-slate-200 border-2 border-slate-300 text-slate-950 text-sm font-bold rounded-xl flex items-center gap-1.5 transition-colors active:scale-95 cursor-pointer shadow-2xs"
        >
          <ArrowLeft className="w-4 h-4 text-slate-950" />
          <span>Painel</span>
        </button>

        {/* Controles de Paginação Adaptativos */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white border-2 border-slate-300 flex items-center justify-center text-slate-950 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed hover:bg-slate-100 active:scale-90 transition-all cursor-pointer shadow-2xs"
            aria-label="Página anterior"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>

          <span className="text-sm font-black font-mono text-slate-950">
            {currentPage} / {totalPages}
          </span>

          <button
            type="button"
            disabled={currentPage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl bg-white border-2 border-slate-300 flex items-center justify-center text-slate-950 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed hover:bg-slate-100 active:scale-90 transition-all cursor-pointer shadow-2xs"
            aria-label="Próxima página"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
        </div>
      </div>
    </div>
  );
};
