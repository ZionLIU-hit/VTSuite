import React from 'react';
import { FeatureMark } from './icons.js';

type Feature = React.ComponentProps<typeof FeatureMark>['kind'];
const titles: Record<Feature, string> = {
  telecommand: '遥控', telemetry: '遥测', monitoring: '判读',
  history: '历史查询', testing: '测试细则', running: '运行监视',
};

type HeaderProps = {
  kind: Feature;
  receiving?: boolean;
  statusTone?: 'good' | 'bad';
  statusLabel?: string;
  model?: string;
  context?: React.ReactNode;
  children: React.ReactNode;
  actionsClassName?: string;
};

export function WorkbenchHeader({ kind, receiving, statusTone, statusLabel, model, context, children, actionsClassName = '' }: HeaderProps) {
  return <header className="vt-workspace-header" data-feature={kind}>
    <div className="vt-workspace-identity">
      <FeatureMark kind={kind} size={20} receiving={receiving} statusTone={statusTone} statusLabel={statusLabel}/>
      <h1>{titles[kind]}</h1>
      <span className="vt-workspace-model" title={model}>{model || '未选择型号'}</span>
      {context}
    </div>
    <div className={'vt-workspace-actions ' + actionsClassName}>{children}</div>
  </header>;
}
