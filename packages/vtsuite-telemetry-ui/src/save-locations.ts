import { experimentDataSource, recordingSubdirectory } from '../../vtsuite-library/src/resource-kinds.js';

export type SaveLocationGroup = 'new' | 'saveAs' | 'export' | 'record' | 'raw';
export interface SaveLocation { sourceId: string; relativeDirectory: string }
export type SaveLocations = Partial<Record<SaveLocationGroup, SaveLocation>>;
export interface DestinationSource { id: string; type: string; category?: string; displayName?: string; resourceKind?: string; absolutePath?: string }
export function saveLocationGroup(kind: string): SaveLocationGroup | undefined {
  if(['new','new-set','open'].includes(kind))return 'new';if(kind==='save-as')return 'saveAs';if(['export','source-export','library-copy'].includes(kind))return 'export';if(kind==='record-location')return 'record';if(kind==='record'||kind==='raw')return kind;return undefined;
}
export function initialSaveLocation(sources: DestinationSource[], saved: SaveLocations, group: SaveLocationGroup,
    filename: string, projectRoot?: string): SaveLocation & { relativePath: string } {
  const directories = sources.filter(source => source.type === 'directory');
  const remembered = saved[group];
  const configured = directories.find(source => source.id === remembered?.sourceId);
  const data = experimentDataSource(directories, projectRoot);
  const fallback = group === 'record' || group === 'raw' ? data
    : directories.find(source => source.resourceKind === 'tm_protocol') ?? directories.find(source => source.category === '协议与配置');
  const source = configured ?? fallback ?? directories[0];
  const previous = configured && remembered ? remembered.relativeDirectory : '';
  const relativeDirectory = group === 'record' ? recordingSubdirectory(previous, !!source && source === data) : previous;
  return { sourceId: source?.id ?? '', relativeDirectory, relativePath: relativeDirectory ? relativeDirectory + '/' + filename : filename };
}
export function destinationDirectory(relativePath:string):string { const normalized=relativePath.replaceAll('\\','/');const index=normalized.lastIndexOf('/');return index<0?'':normalized.slice(0,index); }
