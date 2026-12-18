import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';

export function PagedList<T extends { id: number }>({items, label, matches, empty = 'No matching devices.', filterKey, children}: {
  items:T[];
  label:string;
  matches:(item:T, query:string)=>boolean;
  empty?:string;
  filterKey?:string;
  children:(item:T)=>React.ReactNode;
}) {
  const [query,setQuery] = useState('');
  const [anchor,setAnchor] = useState(0);
  const [size,setSize] = useState(1);
  const list = useRef<HTMLUListElement>(null);
  const measured = useRef({layout:'', height:0});
  const term = query.trim().toLowerCase();
  const filtered = term ? items.filter(item=>matches(item,term)) : items;
  useLayoutEffect(()=>setAnchor(0),[filterKey]);
  const pages = Math.max(1, Math.ceil(filtered.length / size));
  // Keep the same item in view when the number of rows or columns changes.
  const current = Math.min(Math.floor(anchor / size), pages - 1);
  const start = current * size;
  const end = Math.min(start + size, filtered.length);

  const fit = useCallback(()=>{
    const rows = list.current;
    const item = rows?.firstElementChild?.firstElementChild;
    if (!rows?.clientWidth || !rows.clientHeight || !item) return;
    const columns = getComputedStyle(rows).gridTemplateColumns.split(' ').length;
    const bounds = rows.getBoundingClientRect();
    const height = bounds.height / Math.ceil(rows.childElementCount / columns);
    const viewport = Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight);
    // Keep wrapped rows stable, but remeasure when a container query changes the row layout.
    const layout = [bounds.width,viewport,columns,getComputedStyle(item).minHeight].join('/');
    const rowHeight = measured.current.layout===layout ? Math.max(measured.current.height,height) : height;
    measured.current = {layout, height:rowHeight};
    const sheet = rows.closest<HTMLElement>('.onyx-modal-sheet');
    let available: number;
    if (sheet) {
      const limit = Math.min(viewport, parseFloat(getComputedStyle(sheet).maxHeight) || viewport);
      available = limit - (sheet.scrollHeight - rows.offsetHeight) - (sheet.offsetHeight - sheet.clientHeight);
    } else {
      const main = rows.closest('main') || document.body;
      available = viewport - bounds.top - window.scrollY - parseFloat(getComputedStyle(main).paddingBottom);
    }
    setSize(Math.max(1, Math.floor(available / rowHeight)) * columns);
  },[]);

  useLayoutEffect(fit);
  useEffect(()=>{
    const rows = list.current!;
    const sheet = rows.closest<HTMLElement>('.onyx-modal-sheet');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    observer?.observe(rows);
    if (sheet) observer?.observe(sheet);
    window.addEventListener('resize',fit);
    window.visualViewport?.addEventListener('resize',fit);
    sheet?.addEventListener('toggle',fit,true);
    return ()=>{
      observer?.disconnect();
      window.removeEventListener('resize',fit);
      window.visualViewport?.removeEventListener('resize',fit);
      sheet?.removeEventListener('toggle',fit,true);
    };
  },[fit]);

  return <div className="device-pages">
    <div className="page-tools flex items-center justify-between gap-1 sm:gap-3 py-2">
      <div className="relative min-w-0 flex-1 max-w-sm">
        <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none"/>
        <input type="search" className="onyx-input pl-9 sm:pl-9 pr-1.5" aria-label={'Search '+label}
          placeholder="Search" value={query} onChange={e=>{setQuery(e.target.value);setAnchor(0);}}/>
      </div>
      {pages>1 && <div className="flex items-center gap-1 shrink-0">
        <span className="hidden sm:inline text-zinc-400 tabular-nums mr-3">{start+1}{start+1<end && '–'+end} of {filtered.length}</span>
        <button type="button" className="btn-onyx-icon" aria-label="Previous page" disabled={!current} onClick={()=>setAnchor(start-size)}>
          <ChevronLeft size={18}/>
        </button>
        <span role="status" className="text-sm tabular-nums text-zinc-300 text-center min-w-10">
          <span className="sr-only">Page </span>{current+1} / {pages}
        </span>
        <button type="button" className="btn-onyx-icon" aria-label="Next page" disabled={current+1>=pages} onClick={()=>setAnchor(start+size)}>
          <ChevronRight size={18}/>
        </button>
      </div>}
    </div>
    <ul ref={list} aria-label={label} className="device-page">
      {filtered.slice(start,end).map(d=><li key={d.id}>{children(d)}</li>)}
    </ul>
    {!filtered.length && <div className="py-4 text-center text-sm" role="status">
      {empty}
      {query && <button type="button" className="text-[var(--signal)] min-h-11 ml-2" onClick={()=>{setAnchor(0);setQuery('');}}>Clear search</button>}
    </div>}
  </div>;
}
