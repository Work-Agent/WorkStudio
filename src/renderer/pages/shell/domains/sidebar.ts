import { create } from 'zustand';

export type SidebarView = 'main' | 'search';

/** 搜索面板内部的检索范围。 */
export type SearchMode = 'all' | 'files' | 'content' | 'tasks';

interface SidebarState {
  view: SidebarView;
  searchMode: SearchMode;
  searchQuery: string;
  setView: (view: SidebarView) => void;
  setSearchMode: (mode: SearchMode) => void;
  setSearchQuery: (query: string) => void;
}

/** 侧栏自身的瞬时状态；不写主进程、不进入任何全局数据层。 */
export const useSidebarStore = create<SidebarState>()((set) => ({
  view: 'main',
  searchMode: 'content',
  searchQuery: '',
  setView: (view) =>
    set(view === 'main' ? { view, searchQuery: '' } : { view }),
  setSearchMode: (searchMode) => set({ searchMode }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
}));
