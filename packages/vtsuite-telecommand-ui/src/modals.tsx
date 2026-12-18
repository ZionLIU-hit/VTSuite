import { BinBatchInterface } from './bin-batch-interface.js';
import { RouteDefaultsDialog } from './route-defaults-dialog.js';
import { CatalogEditDialog } from './catalog-edit-dialog.js';
import { BinSettings } from './bin-catalog.js';
import { NewDefinition } from './new-command-dialog.js';
import { useTc } from './components.js';
import { FieldDialog, type FieldDialogState } from './field-dialogs.js';
import { type ModalProps as Props } from './modal-frame.js';
import { SimpleModal } from './simple-modals.js';
import { RegisteredResourcePicker } from './registered-resource-picker.js';
import { ProtocolFileModal } from './protocol-file-modal.js';
import { ParameterTableManager } from './parameter-injection.js';
import { InjectionFormats } from './injection-formats.js';
import { SceneProtocolImport } from './scene-protocol-entry.js';
import { XlsxProtocolModal } from './xlsx-protocol-modal.js';
import { SaveBinModal } from './save-bin-modal.js';
export function Modals(props: Props) {
  const state = useTc(props.controller), modal = state.modal; if (!modal) return null;
  if (modal.kind === 'bin-batch-interface') return <BinBatchInterface key={state.modelId} controller={props.controller}
    folder={modal.folder} resourceIds={modal.resourceIds}/>;
  if (modal.kind === 'route-defaults') return <RouteDefaultsDialog key={state.modelId} controller={props.controller} assignment={modal.assignment}/>;
  if (modal.kind === 'pending-transfer') return null;
  if (modal.kind === 'injection-formats') return <InjectionFormats key={JSON.stringify([state.modelId,state.protocolDraft?.resourceId,state.commandId])} controller={props.controller}/>;
  if (modal.kind === 'scene-protocol') return <SceneProtocolImport key={state.modelId} controller={props.controller} model={state.modelId}/>;
  if (modal.kind === 'xlsx-protocol') return <XlsxProtocolModal key={state.modelId} controller={props.controller}/>;
  if (modal.kind === 'parameter-table') return <ParameterTableManager key={state.modelId} modelId={state.modelId} controller={props.controller} onClose={() => props.controller.patch({ modal: null })}/>;
  if (modal.kind === 'resource') return <RegisteredResourcePicker {...props}/>;
  if (modal.kind === 'protocol-file') return <ProtocolFileModal key={state.modelId + modal.action} {...props}/>;
  if (modal.kind === 'save-bin') return <SaveBinModal {...props}/>;
  if (modal.kind === 'field-editor') return <FieldDialog key={state.commandId + ':' + modal.index + ':' + modal.editor} controller={props.controller} modal={modal as FieldDialogState}/>;
  if (modal.kind === 'catalog-edit') return <CatalogEditDialog key={state.modelId + ':' + modal.edit.original.resourceId} controller={props.controller} edit={modal.edit}/>;
  if (modal.kind === 'bin-settings') return <BinSettings key={state.modelId + ':' + state.binId} {...props}/>;
  if (modal.kind === 'command-new' || modal.kind === 'command-clone') return <NewDefinition {...props}/>;
  return <SimpleModal {...props}/>;
}
