import React, { useState, useRef } from 'react';
import {
  Plus,
  UtensilsCrossed,
  Image as ImageIcon,
  Camera,
  DollarSign,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Edit2,
  Trash2,
  Check,
  X,
  Search,
  Layers,
  UploadCloud,
  Package,
  Sparkles,
} from 'lucide-react';
import { KioskProfile, MenuItem, MenuCategory } from '../data/kiosksData';
import { ResilientImage } from './ResilientImage';
import { operationsApiClient } from '../services/operationsApiClient';
import { KioskAttendantLoginModal } from './kiosk/KioskAttendantLoginModal';
import { ManagerPinAuthModal } from './kiosk/ManagerPinAuthModal';

interface KioskMenuManagementScreenProps {
  activeKiosk: KioskProfile;
  onUpdateMenu: (updatedMenu: MenuItem[]) => void;
  onToggleStock: (menuItemId: string) => void;
}

const DEFAULT_CATEGORIES: string[] = [
  'Bebidas',
  'Porções',
  'Lanches',
  'Refeições',
  'Sobremesas',
  'Petiscos',
  'Pratos',
  'Outros',
];

/**
 * Utilitário de redimensionamento e compressão de imagens via HTML5 Canvas
 * Comprime para JPEG com largura/altura máxima de 800px e qualidade 0.75 (~30KB-80KB)
 */
async function compressImageFile(file: File): Promise<{ dataUrl: string; mimeType: string; sizeBytes: number }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Erro ao ler arquivo da imagem.'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagem inválido ou corrompido.'));
      img.onload = () => {
        const maxDimension = 800;
        let width = img.width;
        let height = img.height;

        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          const raw = e.target?.result as string;
          return resolve({ dataUrl: raw, mimeType: file.type || 'image/jpeg', sizeBytes: file.size });
        }

        ctx.drawImage(img, 0, 0, width, height);
        const mimeType = 'image/jpeg';
        const dataUrl = canvas.toDataURL(mimeType, 0.75);
        const base64Len = dataUrl.length - (dataUrl.indexOf(',') + 1);
        const sizeBytes = Math.ceil((base64Len * 3) / 4);

        resolve({ dataUrl, mimeType, sizeBytes });
      };
      img.src = e.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
}

export const KioskMenuManagementScreen: React.FC<KioskMenuManagementScreenProps> = ({
  activeKiosk,
  onUpdateMenu,
  onToggleStock,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<string>('Todas');
  const [searchQuery, setSearchQuery] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<MenuItem | null>(null);
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<MenuItem | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isUploadingImage, setIsUploadingImage] = useState(false);

  // Form State
  const [name, setName] = useState('');
  const [category, setCategory] = useState<string>('Bebidas');
  const [isNewCategory, setIsNewCategory] = useState(false);
  const [customCategory, setCustomCategory] = useState('');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState<number | string>('');
  const [prepTimeMinutes, setPrepTimeMinutes] = useState<number | string>(10);
  const [servingInfo, setServingInfo] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [isStockControlled, setIsStockControlled] = useState(false);
  const [stockQuantity, setStockQuantity] = useState<number | string>(50);
  const [inStock, setInStock] = useState(true);

  // Hidden File Inputs for Camera and Gallery
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);

  // Unique category list derived from default + existing items in kiosk menu
  const existingCategories = Array.from(
    new Set([...DEFAULT_CATEGORIES, ...activeKiosk.menu.map((m) => m.category).filter(Boolean)])
  );

  const handleOpenAddModal = () => {
    setEditingItem(null);
    setName('');
    const initialCat = selectedCategory === 'Todas' ? 'Bebidas' : selectedCategory;
    setCategory(initialCat);
    setIsNewCategory(false);
    setCustomCategory('');
    setDescription('');
    setPrice('');
    setPrepTimeMinutes(10);
    setServingInfo('');
    setImageUrl('');
    setImagePreview(null);
    setIsStockControlled(false);
    setStockQuantity(50);
    setInStock(true);
    setErrorMessage(null);
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (item: MenuItem) => {
    setEditingItem(item);
    setName(item.name);
    setCategory(item.category);
    setIsNewCategory(false);
    setCustomCategory('');
    setDescription(item.description || '');
    setPrice(item.price);
    setPrepTimeMinutes(item.prepTimeMinutes || 10);
    setServingInfo(item.servingInfo || '');
    setImageUrl(item.imageUrl || '');
    setImagePreview(item.imageUrl || null);
    setIsStockControlled(item.stockQuantity !== undefined && item.stockQuantity !== null);
    setStockQuantity(item.stockQuantity !== undefined && item.stockQuantity !== null ? item.stockQuantity : 50);
    setInStock(item.inStock);
    setErrorMessage(null);
    setIsModalOpen(true);
  };

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setErrorMessage('Por favor selecione um arquivo de imagem válido (JPG, PNG ou WebP).');
      return;
    }

    try {
      setIsUploadingImage(true);
      setErrorMessage(null);

      // Comprime no cliente para diminuir tráfego e acelerar envio no celular
      const compressed = await compressImageFile(file);
      setImagePreview(compressed.dataUrl);

      // Salva imagem no armazenamento persistente do backend associado ao quiosque
      const uploadRes = await operationsApiClient.uploadProductImage(
        activeKiosk.id,
        compressed.dataUrl,
        compressed.mimeType
      );

      if (uploadRes.success && uploadRes.data?.imageUrl) {
        setImageUrl(uploadRes.data.imageUrl);
      } else if (uploadRes.statusCode === 403 && uploadRes.mustChangePassword) {
        operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
          mustChangePassword: true,
        });
        setErrorMessage(
          uploadRes.errorMessage ||
            'Troca obrigatória da senha inicial do proprietário pendente.'
        );
      } else if (uploadRes.statusCode === 403 && uploadRes.mustChangePin) {
        operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
          mustChangePin: true,
        });
        setErrorMessage(
          uploadRes.errorMessage ||
            'Troca obrigatória do PIN inicial do gestor pendente.'
        );
      } else if (uploadRes.statusCode === 401 || uploadRes.statusCode === 403) {
        setErrorMessage(
          uploadRes.errorMessage ||
            'Sem permissão ou sessão expirada para enviar imagem do produto.'
        );
        if (uploadRes.statusCode === 401) {
          setShowAuthModal(true);
        }
      } else {
        // Fallback: mantém dataUrl em preview apenas quando não há bloqueio de autenticação/permissão
        setImageUrl(compressed.dataUrl);
      }
    } catch (err) {
      console.error('Erro ao processar foto:', err);
      setErrorMessage('Erro ao comprimir e salvar imagem. Tente novamente.');
    } finally {
      setIsUploadingImage(false);
      // Limpa input para permitir selecionar a mesma foto novamente se desejar
      e.target.value = '';
    }
  };

  const [showAuthModal, setShowAuthModal] = useState(false);
  const [editPinModalOpen, setEditPinModalOpen] = useState(false);

  const submitCreateNewProduct = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setErrorMessage('O nome do produto é obrigatório.');
      return;
    }

    const finalCategory = isNewCategory ? customCategory.trim() : category.trim();
    if (!finalCategory) {
      setErrorMessage('A categoria do produto é obrigatória.');
      return;
    }

    const numPrice = typeof price === 'number' ? price : parseFloat(String(price).replace(',', '.'));
    if (isNaN(numPrice) || numPrice <= 0) {
      setErrorMessage('Informe um preço de venda válido maior que zero (R$).');
      return;
    }

    const numPrep = typeof prepTimeMinutes === 'number' ? prepTimeMinutes : parseInt(String(prepTimeMinutes), 10) || 10;
    const finalStockQuantity = isStockControlled
      ? typeof stockQuantity === 'number'
        ? Math.max(0, Math.floor(stockQuantity))
        : Math.max(0, parseInt(String(stockQuantity), 10) || 0)
      : undefined;

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const createRes = await operationsApiClient.addMenuItem(activeKiosk.id, {
        name: cleanName,
        category: finalCategory,
        description: description.trim(),
        price: numPrice,
        prepTimeMinutes: numPrep,
        servingInfo: servingInfo.trim(),
        imageUrl: imageUrl || '',
        inStock,
        stockQuantity: finalStockQuantity,
        voiceKeywords: cleanName.toLowerCase().split(/\s+/),
      });

      if (!createRes.success || !createRes.data) {
        if (createRes.statusCode === 403 && createRes.mustChangePassword) {
          operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
            mustChangePassword: true,
          });
          throw new Error(
            createRes.errorMessage ||
              'Troca obrigatória da senha inicial do proprietário pendente.'
          );
        }
        if (createRes.statusCode === 403 && createRes.mustChangePin) {
          operationsApiClient.notifyMandatorySecurityRequirement(activeKiosk.id, {
            mustChangePin: true,
          });
          throw new Error(
            createRes.errorMessage ||
              'Troca obrigatória do PIN inicial do gestor pendente.'
          );
        }
        if (
          createRes.statusCode === 401 ||
          (createRes.statusCode !== 403 &&
            (createRes.errorMessage?.includes('Autenticação') ||
              createRes.errorMessage?.includes('Sessão')))
        ) {
          setShowAuthModal(true);
          return;
        }
        throw new Error(createRes.errorMessage || 'Falha ao cadastrar produto no servidor.');
      }

      const createdProduct = createRes.data;
      onUpdateMenu([createdProduct, ...activeKiosk.menu]);
      setToastMessage(`Produto "${cleanName}" adicionado ao cardápio com sucesso!`);
      setIsModalOpen(false);
      setTimeout(() => setToastMessage(null), 3500);
    } catch (err: any) {
      setErrorMessage(err.message || 'Erro ao comunicar com o servidor.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const submitEditProductWithPin = async (managerPin: string) => {
    if (!editingItem) return;
    const cleanName = name.trim();
    const finalCategory = isNewCategory ? customCategory.trim() : category.trim();
    const numPrice = typeof price === 'number' ? price : parseFloat(String(price).replace(',', '.'));
    const numPrep = typeof prepTimeMinutes === 'number' ? prepTimeMinutes : parseInt(String(prepTimeMinutes), 10) || 10;
    const finalStockQuantity = isStockControlled
      ? typeof stockQuantity === 'number'
        ? Math.max(0, Math.floor(stockQuantity))
        : Math.max(0, parseInt(String(stockQuantity), 10) || 0)
      : undefined;

    const updateRes = await operationsApiClient.updateMenuItem(
      activeKiosk.id,
      editingItem.id,
      {
        name: cleanName,
        category: finalCategory as MenuCategory,
        description: description.trim(),
        price: numPrice,
        prepTimeMinutes: numPrep,
        servingInfo: servingInfo.trim(),
        imageUrl: imageUrl || '',
        inStock,
        stockQuantity: finalStockQuantity,
      },
      managerPin
    );

    if (!updateRes.success || !updateRes.data) {
      return {
        success: false,
        errorMessage: updateRes.errorMessage,
        locked: updateRes.locked,
        lockedRemainingSeconds: updateRes.lockedRemainingSeconds,
        remainingAttempts: updateRes.remainingAttempts,
      };
    }

    const updatedProduct = updateRes.data;
    const newMenu = activeKiosk.menu.map((m) => (m.id === editingItem.id ? updatedProduct : m));
    onUpdateMenu(newMenu);
    setToastMessage(`Produto "${cleanName}" atualizado com sucesso!`);
    setEditPinModalOpen(false);
    setIsModalOpen(false);
    setTimeout(() => setToastMessage(null), 3500);
    return { success: true };
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setErrorMessage('O nome do produto é obrigatório.');
      return;
    }

    const finalCategory = isNewCategory ? customCategory.trim() : category.trim();
    if (!finalCategory) {
      setErrorMessage('A categoria do produto é obrigatória.');
      return;
    }

    const numPrice = typeof price === 'number' ? price : parseFloat(String(price).replace(',', '.'));
    if (isNaN(numPrice) || numPrice <= 0) {
      setErrorMessage('Informe um preço de venda válido maior que zero (R$).');
      return;
    }

    if (editingItem) {
      // Exige autorização imediata por PIN do gerente para confirmar edição
      setEditPinModalOpen(true);
      return;
    }

    const token = operationsApiClient.getOperatorToken(activeKiosk.id);
    if (!token) {
      setShowAuthModal(true);
      return;
    }
    await submitCreateNewProduct();
  };

  const submitDeleteProductWithPin = async (managerPin: string) => {
    if (!deleteConfirmItem) return;
    const itemToDelete = deleteConfirmItem;

    const res = await operationsApiClient.deleteMenuItem(activeKiosk.id, itemToDelete.id, managerPin);
    if (!res.success) {
      return {
        success: false,
        errorMessage: res.errorMessage,
        locked: res.locked,
        lockedRemainingSeconds: res.lockedRemainingSeconds,
        remainingAttempts: res.remainingAttempts,
      };
    }

    const filtered = activeKiosk.menu.filter((m) => m.id !== itemToDelete.id);
    onUpdateMenu(filtered);
    setToastMessage(`Produto "${itemToDelete.name}" removido do cardápio.`);
    setDeleteConfirmItem(null);
    setTimeout(() => setToastMessage(null), 3500);
    return { success: true };
  };

  const handleQuickToggleStock = async (item: MenuItem) => {
    const newInStock = !item.inStock;
    try {
      const res = await operationsApiClient.updateMenuItemStock(
        activeKiosk.id,
        item.id,
        newInStock,
        item.stockQuantity
      );
      if (res.success) {
        const updated = activeKiosk.menu.map((m) => (m.id === item.id ? { ...m, inStock: newInStock } : m));
        onUpdateMenu(updated);
        onToggleStock(item.id);
      }
    } catch (err) {
      console.error('Erro ao alternar estoque:', err);
    }
  };

  // Filtragem dos itens por categoria e pesquisa
  const filteredItems = activeKiosk.menu.filter((item) => {
    const matchesCat = selectedCategory === 'Todas' || item.category === selectedCategory;
    const matchesSearch =
      searchQuery === '' ||
      item.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      item.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
      item.category.toLowerCase().includes(searchQuery.toLowerCase());

    return matchesCat && matchesSearch;
  });

  return (
    <div className="space-y-4 pb-20 pr-2 sm:pr-3 animate-fade-in text-slate-900 [scrollbar-gutter:stable]">
      {/* Toast Feedback */}
      {toastMessage && (
        <div className="p-3 bg-emerald-50 border border-emerald-300 text-emerald-950 rounded-2xl text-xs flex items-center justify-between shadow-md animate-fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="font-bold">{toastMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            className="text-emerald-700 font-bold p-1 hover:text-emerald-900"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Top Action Bar */}
      <div className="bg-white rounded-3xl p-4 border-2 border-slate-300 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <UtensilsCrossed className="w-5 h-5 text-sky-600 shrink-0" />
              <h2 className="text-base sm:text-lg font-black text-slate-950 leading-tight">
                Gerenciar Cardápio
              </h2>
            </div>
            <p className="text-xs font-semibold text-slate-600 mt-0.5">
              {activeKiosk.menu.length === 0
                ? 'Cardápio vazio · Cadastre seus próprios produtos item por item'
                : `${activeKiosk.menu.length} ${activeKiosk.menu.length === 1 ? 'produto cadastrado' : 'produtos cadastrados'} · Sincronizado com a areia`}
            </p>
          </div>

          <button
            type="button"
            onClick={handleOpenAddModal}
            className="min-h-[48px] px-4 py-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs sm:text-sm font-black flex items-center justify-center gap-2 shadow-xs transition-all active:scale-95 shrink-0 cursor-pointer"
          >
            <Plus className="w-5 h-5 stroke-[3]" />
            <span>Adicionar Produto</span>
          </button>
        </div>

        {/* Campo de Pesquisa */}
        <div className="relative">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Pesquisar produtos pelo nome ou descrição..."
            className="w-full min-h-[44px] pl-9 pr-3 py-2.5 text-xs sm:text-sm font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-sky-600 shadow-2xs"
          />
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-3 text-slate-500 hover:text-slate-800 p-1"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Categorias Dinâmicas com Contadores em Pílulas de Alto Contraste */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1">
          <button
            type="button"
            onClick={() => setSelectedCategory('Todas')}
            className={`min-h-[38px] px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all whitespace-nowrap cursor-pointer ${
              selectedCategory === 'Todas'
                ? 'bg-slate-950 text-white font-black shadow-xs'
                : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-100'
            }`}
          >
            Todas ({activeKiosk.menu.length})
          </button>

          {existingCategories.map((cat) => {
            const count = activeKiosk.menu.filter((m) => m.category === cat).length;
            return (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`min-h-[38px] px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all whitespace-nowrap flex items-center gap-1.5 cursor-pointer ${
                  selectedCategory === cat
                    ? 'bg-sky-600 text-white font-black shadow-xs'
                    : 'bg-white text-slate-800 border border-slate-300 hover:bg-slate-100'
                }`}
              >
                <span>{cat}</span>
                <span className="text-[10px] font-mono font-bold opacity-90">({count})</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Lista de Produtos do Quiosque em 1 Coluna */}
      <div className="space-y-3">
        {filteredItems.length === 0 ? (
          <div className="p-8 text-center bg-white rounded-3xl border-2 border-dashed border-slate-300 text-slate-500 space-y-3 shadow-2xs">
            <div className="w-12 h-12 rounded-2xl bg-sky-100 text-sky-700 flex items-center justify-center mx-auto">
              <UtensilsCrossed className="w-6 h-6 stroke-[2]" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black text-slate-950">
                {activeKiosk.menu.length === 0
                  ? 'Nenhum produto cadastrado ainda'
                  : 'Nenhum produto encontrado nesta busca'}
              </h3>
              <p className="text-xs sm:text-sm font-semibold text-slate-600 max-w-xs mx-auto mt-1">
                {activeKiosk.menu.length === 0
                  ? 'Seu quiosque começa com o cardápio limpo. Toque no botão abaixo para adicionar seus pratos, porções e bebidas com fotos reais.'
                  : 'Tente limpar a busca ou mudar o filtro de categoria.'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenAddModal}
              className="min-h-[48px] px-5 py-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs sm:text-sm font-black inline-flex items-center gap-2 shadow-xs active:scale-95 cursor-pointer"
            >
              <Plus className="w-5 h-5 stroke-[3]" />
              <span>Cadastrar Primeiro Produto</span>
            </button>
          </div>
        ) : (
          filteredItems.map((item) => (
            <div
              key={item.id}
              className={`w-full bg-white rounded-2xl border-2 transition-all p-3.5 sm:p-4 space-y-3 shadow-2xs ${
                item.inStock ? 'border-slate-300' : 'border-slate-300 bg-slate-50/90'
              }`}
            >
              {/* Bloco Superior: Foto Real do Produto + Informações Principais (Área Independente) */}
              <div className="flex items-start gap-3.5 w-full min-w-0">
                {/* Foto Real do Produto */}
                <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-xl overflow-hidden bg-slate-100 shrink-0 relative border border-slate-300 shadow-2xs">
                  {item.imageUrl ? (
                    <ResilientImage
                      src={item.imageUrl}
                      alt={item.name}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center text-slate-400 p-2 text-center bg-slate-50">
                      <ImageIcon className="w-6 h-6 text-slate-300" />
                      <span className="text-[10px] font-bold text-slate-500 mt-1">Sem foto</span>
                    </div>
                  )}
                  {!item.inStock && (
                    <div className="absolute inset-0 bg-slate-950/80 flex items-center justify-center p-1 text-center">
                      <span className="text-[10px] font-black text-rose-300 uppercase tracking-wider">
                        Esgotado
                      </span>
                    </div>
                  )}
                </div>

                {/* Informações Principais do Produto */}
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-black uppercase tracking-wider px-2.5 py-0.5 rounded-lg bg-sky-100 text-sky-900 border border-sky-300">
                      {item.category}
                    </span>
                    <span className="text-xs font-mono font-bold text-slate-600">
                      ~{item.prepTimeMinutes || 10} min
                    </span>
                  </div>

                  <h3 className="text-base sm:text-lg font-black text-slate-950 leading-snug break-words">
                    {item.name}
                  </h3>

                  {item.description && (
                    <p className="text-xs text-slate-600 font-medium line-clamp-2 leading-relaxed">
                      {item.description}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <span className="text-base sm:text-lg font-mono font-black tabular-nums text-slate-950">
                      R$ {item.price.toFixed(2).replace('.', ',')}
                    </span>

                    {item.stockQuantity !== undefined && (
                      <span className="inline-flex items-center gap-1 text-xs font-bold font-mono text-slate-700 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                        <Package className="w-3.5 h-3.5 text-slate-500" />
                        <span>Qtd: {item.stockQuantity} un</span>
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Bloco Inferior: Barra de Ações (Área Independente 100% Separada da Foto e da Barra de Rolagem) */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2.5 border-t border-slate-200 w-full pr-1 sm:pr-2">
                {/* Botão de Alternar Disponibilidade (Totalmente visível e fácil de tocar) */}
                <button
                  type="button"
                  onClick={() => handleQuickToggleStock(item)}
                  className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-black transition-all cursor-pointer flex items-center gap-1.5 shadow-2xs ${
                    item.inStock
                      ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                      : 'bg-rose-700 text-white hover:bg-rose-600'
                  }`}
                  title={item.inStock ? 'Marcar como Esgotado' : 'Marcar como Disponível'}
                >
                  <span>{item.inStock ? 'Disponível ✓' : 'Esgotado ✗'}</span>
                </button>

                <div className="flex items-center gap-2">
                  {/* Botão Editar */}
                  <button
                    type="button"
                    onClick={() => handleOpenEditModal(item)}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 text-xs sm:text-sm font-bold flex items-center gap-1 transition-colors cursor-pointer shadow-2xs"
                    title="Editar produto"
                    aria-label={`Editar ${item.name}`}
                  >
                    <Edit2 className="w-4 h-4 text-slate-800" />
                    <span>Editar</span>
                  </button>

                  {/* Botão Excluir */}
                  <button
                    type="button"
                    onClick={() => setDeleteConfirmItem(item)}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 text-xs sm:text-sm font-bold flex items-center gap-1 transition-colors cursor-pointer shadow-2xs"
                    title="Remover produto"
                    aria-label={`Excluir ${item.name}`}
                  >
                    <Trash2 className="w-4 h-4 text-rose-600" />
                    <span>Excluir</span>
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Inputs Ocultos de Câmera e Galeria */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleImageFileChange}
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleImageFileChange}
      />

      {/* ========================================================================= */}
      {/* MODAL DE CADASTRO / EDIÇÃO DE PRODUTO                                     */}
      {/* ========================================================================= */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-xs animate-fade-in select-none">
          <div className="w-full max-w-lg bg-white rounded-3xl p-5 sm:p-6 shadow-2xl border-2 border-slate-300 space-y-4 max-h-[92vh] overflow-y-auto pr-4 sm:pr-6 text-slate-900 [scrollbar-gutter:stable]">
            {/* Cabeçalho do Modal */}
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-sky-100 border border-sky-300 text-sky-800 flex items-center justify-center shrink-0 shadow-2xs">
                  <UtensilsCrossed className="w-5 h-5 stroke-[2.5]" />
                </div>
                <h3 className="text-base sm:text-lg font-black text-slate-950">
                  {editingItem ? 'Editar Produto' : 'Adicionar Novo Produto'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center transition-colors cursor-pointer shadow-2xs"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {errorMessage && (
              <div className="p-3 bg-rose-100 border border-rose-300 text-rose-950 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-2 shadow-2xs">
                <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            <form onSubmit={handleSaveProduct} className="space-y-4">
              {/* Foto Real do Produto */}
              <div className="space-y-2">
                <label className="block text-xs sm:text-sm font-bold text-slate-800">
                  Foto Real do Produto
                </label>

                <div className="flex items-center gap-3">
                  {/* Prévia da Foto */}
                  <div className="w-20 h-20 sm:w-24 sm:h-24 rounded-2xl overflow-hidden bg-slate-100 border-2 border-slate-300 shrink-0 relative flex items-center justify-center shadow-2xs">
                    {imagePreview ? (
                      <img
                        src={imagePreview}
                        alt="Prévia"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="text-center p-1 text-slate-400">
                        <Camera className="w-6 h-6 mx-auto mb-0.5 text-slate-300" />
                        <span className="text-[10px] font-bold block text-slate-500">Sem foto</span>
                      </div>
                    )}
                    {isUploadingImage && (
                      <div className="absolute inset-0 bg-slate-950/70 flex items-center justify-center text-white text-xs font-black">
                        Enviando...
                      </div>
                    )}
                  </div>

                  {/* Botões de Ação para Foto (Câmera ou Galeria com Touch >= 44px) */}
                  <div className="flex-1 space-y-2">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => cameraInputRef.current?.click()}
                        disabled={isUploadingImage}
                        className="min-h-[44px] flex-1 py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shadow-2xs"
                      >
                        <Camera className="w-4 h-4 text-sky-700" />
                        <span>Tirar Foto</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => galleryInputRef.current?.click()}
                        disabled={isUploadingImage}
                        className="min-h-[44px] flex-1 py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 border border-slate-300 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 shadow-2xs"
                      >
                        <ImageIcon className="w-4 h-4 text-indigo-700" />
                        <span>Galeria</span>
                      </button>
                    </div>

                    {imagePreview && (
                      <button
                        type="button"
                        onClick={() => {
                          setImagePreview(null);
                          setImageUrl('');
                        }}
                        className="text-xs font-bold text-rose-700 hover:underline"
                      >
                        Remover foto selecionada
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Nome do Produto */}
              <div>
                <label className="block text-xs sm:text-sm font-bold text-slate-800 mb-1">
                  Nome do Produto <span className="text-red-600">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Isca de Peixe Crocante, Água de Coco..."
                  className="w-full min-h-[44px] px-3.5 py-2.5 text-xs sm:text-sm font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 shadow-2xs"
                />
              </div>

              {/* Categoria do Produto */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs sm:text-sm font-bold text-slate-800">
                    Categoria <span className="text-red-600">*</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setIsNewCategory(!isNewCategory);
                      if (!isNewCategory) setCustomCategory('');
                    }}
                    className="text-xs font-black text-sky-700 hover:underline"
                  >
                    {isNewCategory ? 'Voltar para lista' : '+ Criar nova categoria'}
                  </button>
                </div>

                {isNewCategory ? (
                  <input
                    type="text"
                    required
                    value={customCategory}
                    onChange={(e) => setCustomCategory(e.target.value)}
                    placeholder="Ex: Lanches Naturais, Frutos do Mar..."
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-xs sm:text-sm font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 shadow-2xs"
                  />
                ) : (
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full min-h-[44px] px-3.5 py-2.5 text-xs sm:text-sm font-bold bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 shadow-2xs cursor-pointer"
                  >
                    {existingCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {/* Preço de Venda e Tempo de Preparo */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs sm:text-sm font-bold text-slate-800 mb-1">
                    Preço de Venda (R$) <span className="text-red-600">*</span>
                  </label>
                  <div className="relative">
                    <span className="absolute left-3.5 top-3 text-xs sm:text-sm font-mono font-black text-slate-500">R$</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0.5"
                      required
                      value={price}
                      onChange={(e) => setPrice(e.target.value)}
                      placeholder="0,00"
                      className="w-full min-h-[44px] pl-10 pr-3 py-2.5 text-xs sm:text-sm font-mono font-black bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 shadow-2xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs sm:text-sm font-bold text-slate-800 mb-1">
                    Preparo Estimado (min)
                  </label>
                  <div className="relative">
                    <input
                      type="number"
                      min="0"
                      max="180"
                      value={prepTimeMinutes}
                      onChange={(e) => setPrepTimeMinutes(e.target.value)}
                      className="w-full min-h-[44px] px-3.5 py-2.5 text-xs sm:text-sm font-mono font-black bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 shadow-2xs"
                    />
                    <Clock className="w-4 h-4 text-slate-500 absolute right-3.5 top-3.5" />
                  </div>
                </div>
              </div>

              {/* Descrição Opcional */}
              <div>
                <label className="block text-xs sm:text-sm font-bold text-slate-800 mb-1">
                  Descrição / Ingredientes (Opcional)
                </label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Ex: Iscas de badejo empanadas na panko, servidas com limão e tártaro..."
                  className="w-full p-3 text-xs sm:text-sm font-semibold bg-slate-50 border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-sky-600 resize-none shadow-2xs"
                />
              </div>

              {/* Controle de Estoque */}
              <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-300 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="text-xs sm:text-sm font-black text-slate-950 block">
                      Controle de Estoque
                    </span>
                    <span className="text-xs text-slate-600 font-medium">
                      {isStockControlled ? 'Controlando unidades disponíveis' : 'Estoque não controlado (ilimitado)'}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setIsStockControlled(!isStockControlled)}
                    className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer shadow-2xs ${
                      isStockControlled
                        ? 'bg-indigo-700 text-white font-black'
                        : 'bg-slate-200 text-slate-800'
                    }`}
                  >
                    {isStockControlled ? 'Controlar Qtd' : 'Ilimitado'}
                  </button>
                </div>

                {isStockControlled && (
                  <div className="pt-2 border-t border-slate-300 flex items-center gap-2">
                    <label className="text-xs sm:text-sm font-bold text-slate-800 whitespace-nowrap">
                      Unidades disponíveis:
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={stockQuantity}
                      onChange={(e) => setStockQuantity(e.target.value)}
                      className="w-28 min-h-[40px] px-3 py-1.5 text-xs sm:text-sm font-mono font-black bg-white border border-slate-300 rounded-xl text-slate-950 focus:outline-none focus:border-indigo-600 shadow-2xs"
                    />
                  </div>
                )}
              </div>

              {/* Disponibilidade para Venda */}
              <div className="flex items-center justify-between p-3.5 bg-slate-50 rounded-2xl border border-slate-300 gap-2">
                <div>
                  <span className="text-xs sm:text-sm font-black text-slate-950 block">
                    Disponibilidade para Venda
                  </span>
                  <span className="text-xs text-slate-600 font-medium">
                    Define se os clientes na praia podem pedir o produto
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setInStock(!inStock)}
                  className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-black transition-all cursor-pointer shadow-2xs ${
                    inStock
                      ? 'bg-emerald-600 text-white'
                      : 'bg-rose-100 text-rose-900 border border-rose-300'
                  }`}
                >
                  {inStock ? 'Disponível ✓' : 'Esgotado ✗'}
                </button>
              </div>

              {/* Botões Salvar e Cancelar com Área de Toque de pelo menos 48px */}
              <div className="pt-3 flex items-center justify-end gap-2.5 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  disabled={isSubmitting}
                  className="min-h-[48px] px-4 py-3 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs sm:text-sm font-bold transition-all cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="min-h-[48px] px-6 py-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs sm:text-sm font-black shadow-xs transition-all active:scale-95 cursor-pointer disabled:opacity-50 flex items-center gap-2"
                >
                  {isSubmitting ? (
                    <span>Salvando...</span>
                  ) : (
                    <>
                      <Check className="w-5 h-5 stroke-[3]" />
                      <span>{editingItem ? 'Salvar Alterações' : 'Salvar Produto'}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Confirmação com PIN do Gerente para Exclusão de Produto */}
      {deleteConfirmItem && (
        <ManagerPinAuthModal
          isOpen={Boolean(deleteConfirmItem)}
          kioskId={activeKiosk.id}
          isDeletion={true}
          targetName={deleteConfirmItem.name}
          targetType="produto"
          onConfirm={submitDeleteProductWithPin}
          onClose={() => setDeleteConfirmItem(null)}
        />
      )}

      {/* Modal de Confirmação com PIN do Gerente para Edição de Produto */}
      {editPinModalOpen && (
        <ManagerPinAuthModal
          isOpen={editPinModalOpen}
          kioskId={activeKiosk.id}
          isDeletion={false}
          targetName={name}
          targetType="produto"
          onConfirm={submitEditProductWithPin}
          onClose={() => setEditPinModalOpen(false)}
        />
      )}

      {/* Modal de Autenticação de Operador para Gestão de Cardápio */}
      {showAuthModal && (
        <KioskAttendantLoginModal
          kioskId={activeKiosk.id}
          kioskName={activeKiosk.name}
          onLoginSuccess={() => {
            setShowAuthModal(false);
            submitCreateNewProduct();
          }}
          onClose={() => setShowAuthModal(false)}
        />
      )}
    </div>
  );
};
