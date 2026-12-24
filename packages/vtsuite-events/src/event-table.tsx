import React from 'react';
import { TableHead } from '../../vtsuite-telecommand-ui/src/catalog-head.js';

export function EventTable({ sendTable, verdictTable, children }: { sendTable: boolean; verdictTable?: boolean; children: React.ReactNode }) {
  const titles = sendTable
    ? ['时间', '类型', '编号', '指令名称', '接口', '指令预览 HEX', '结果']
    : verdictTable ? ['时间', '类型', '编号', '规则 / 步骤名称', '判读范围', '实测值 / 变化', '结果']
    : ['时间', '类型', '编号', '名称', '接口 / 来源', '指令预览 HEX / 内容', '结果'];
  return <table className="vte-send-table">
    <TableHead name="events" storageKey="vtsuite.events.columns.v1" titles={titles}
      tooltips={{ 5: verdictTable ? '点击判读记录查看完整实测值和事件详情' : 'B 令显示表中原码，其他指令显示源包或完整报文 BIN 的开头' }}
      bases={[112, 84, 120, 196, 118, 255, 116]}
      minimum={[92, 76, 60, 92, 70, 100, 74]}
      grow={[0, 0, 1, 3, 1, 5, 0]}/>
    {children}
  </table>;
}
