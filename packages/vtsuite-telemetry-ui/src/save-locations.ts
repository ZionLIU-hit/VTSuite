export type SaveLocationGroup = 'new' | 'saveAs' | 'export' | 'record' | 'raw';
export interface SaveLocation { sourceId: string; relativeDirectory: string }
export type SaveLocations = Partial<Record<SaveLocationGroup, SaveLocation>>;
export interface DestinationSource { id: string; type: string; category?: string; displayName?: string; resourceKind?: string }
export function saveLocationGroup(kind: string): SaveLocationGroup | undefined {
  if(['new','new-set','open'].includes(kind))return 'new';if(kind==='save-as')return 'saveAs';if(['export','source-export','library-copy'].includes(kind))return 'export';if(kind==='record-location')return 'record';if(kind==='record'||kind==='raw')return kind;return undefined;
}
export function initialSaveLocation(sources: DestinationSource[], saved: SaveLocations, group: SaveLocationGroup, filename: string): SaveLocation & {relativePath:string} {
  const directories=sources.filter(source=>source.type==='directory'),remembered=saved[group],exists=remembered&&directories.some(source=>source.id===remembered.sourceId),data=group==='record'||group==='raw';
  const fallback=data?directories.find(source=>source.category==='试验数据')??directories.find(source=>source.displayName==='数据'):directories.find(source=>source.resourceKind==='tm_protocol')??directories.find(source=>source.category==='协议与配置');
  const sourceId=exists?remembered.sourceId:(fallback??directories[0])?.id??'',relativeDirectory=exists?remembered.relativeDirectory:'';
  return {sourceId,relativeDirectory,relativePath:relativeDirectory?relativeDirectory+'/'+filename:filename};
}
export function destinationDirectory(relativePath:string):string { const normalized=relativePath.replaceAll('\\','/');const index=normalized.lastIndexOf('/');return index<0?'':normalized.slice(0,index); }
