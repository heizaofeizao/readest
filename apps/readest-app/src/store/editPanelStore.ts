import { create } from 'zustand';

// State for the native in-reader EPUB editing panel (Readest Edit).
// Mirrors the Notebook panel's store shape so the HeaderBar toggler and the
// ReaderContent mount behave the same way.
interface EditPanelState {
  isEditPanelVisible: boolean;
  isEditPanelPinned: boolean;
  // Bumped after every successful save: BooksGrid keys each BookCell with it,
  // so a bump remounts the reader and re-parses the changed file from disk.
  reloadTokens: Record<string, number>;
  getIsEditPanelVisible: () => boolean;
  toggleEditPanel: () => void;
  toggleEditPanelPin: () => void;
  setEditPanelVisible: (visible: boolean) => void;
  setEditPanelPin: (pinned: boolean) => void;
  bumpReloadToken: (bookKey: string) => void;
}

export const useEditPanelStore = create<EditPanelState>((set, get) => ({
  isEditPanelVisible: false,
  isEditPanelPinned: false,
  reloadTokens: {},
  getIsEditPanelVisible: () => get().isEditPanelVisible,
  toggleEditPanel: () => set((state) => ({ isEditPanelVisible: !state.isEditPanelVisible })),
  toggleEditPanelPin: () => set((state) => ({ isEditPanelPinned: !state.isEditPanelPinned })),
  setEditPanelVisible: (visible: boolean) => set({ isEditPanelVisible: visible }),
  setEditPanelPin: (pinned: boolean) => set({ isEditPanelPinned: pinned }),
  bumpReloadToken: (bookKey: string) =>
    set((state) => ({
      reloadTokens: { ...state.reloadTokens, [bookKey]: (state.reloadTokens[bookKey] ?? 0) + 1 },
    })),
}));
