import type ExcelJS from 'exceljs';
import {createHash} from 'node:crypto';

const headings=['序号','名称','功能ID（十进制）','功能子ID（十进制）','内容（十六进制）','发送方向','备注'];
const nodes=new Map([['前置站VX','VXWORK'],['系统管理单元','VXWORKBB'],['综1模拟器','VXWORKB'],['高通模拟器','VXWORKC']]);
const prefix=Buffer.from([0,17,1]);
export const bNumber=(id:string)=>/^SW_XLSX_MENU_(\d+)$/.exec(id)?.[1];

// Keep in sync with TcBins.cpp. The serial remains the stable workbook key.
export function bCommandCode(description: unknown, serial: string) {
  const text = typeof description === 'string' ? description.slice(0, 256).trim() : '';
  const matches = text.match(/(?<![A-Za-z0-9_])[A-Za-z][Zz][0-9]{1,12}(?![A-Za-z0-9_])/g);
  const code = matches?.[0];
  return code && matches?.length === 1 && (text.startsWith(code) || text.endsWith(code))
    ? code.toUpperCase() : serial;
}

// Keep the index and workbook intact. Only the presentation of a bound row
// changes. Legacy names can start immediately with Chinese text or GNC/ZHYZ.
export function bDisplayIdentity(name: string, description: unknown, serial?: string) {
  const text = name.trim();
  const token = /^([Bb][Zz][0-9]{1,12})(?![0-9])/.exec(text)?.[1];
  const prefixCode = token?.toUpperCase();
  const noteCode = serial ? bCommandCode(description, '') : '';
  const code = noteCode || prefixCode || serial;
  if (!token || code !== prefixCode) return { code, name: text, prefix: '' };
  const rest = text.slice(token.length).replace(/^[\s_—–－-]+/, '');
  return { code, name: rest || text, prefix: rest ? text.slice(0, -rest.length) : text };
}

function cellText(cell:ExcelJS.Cell){
  if(cell.formula || cell.value && typeof cell.value==='object' && 'error' in cell.value)throw Error(cell.address+' 请填写固定值，不能使用公式或错误值。');
  return cell.text.trim();
}

// Keep one entry per serial number, including commands with identical content.
// This is a read-only Sunwise source BIN, not a ready-to-send datagram.
export async function readBWorkbook(bytes:Buffer,signal:AbortSignal){
  const {default:Excel}=await import('exceljs');
  const book=new Excel.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  signal.throwIfAborted();
  const sheet=book.worksheets[0];
  const headers=headings.map((_,i)=>sheet?.getCell(1,i+1).text.trim().replaceAll('(','（').replaceAll(')','）'));
  if(!sheet||headings.slice(0,6).some((title,i)=>title!==headers[i]))
    throw Error('请选择主控发送指令集.xlsx，首行应为序号、名称、功能ID、功能子ID、内容、发送方向。');
  const seen=new Set<number>(),payloads=new Map<string,Buffer>();
  const bins:Record<string,unknown>={};
  let total=0;
  sheet.eachRow((row,i)=>{
    if(i===1)return;
    signal.throwIfAborted();
    const [raw,name,fn,sub,hex,direction,description]=headings.map((_,j)=>cellText(row.getCell(j+1)));
    if(![raw,name,fn,sub,hex,direction,description].some(Boolean))return;
    const serial=row.getCell(1);
    const number=typeof serial.value==='number' && /^0{2,12}$/.test(serial.numFmt) ? raw.padStart(serial.numFmt.length,'0') : raw;
    if(!/^\d{1,12}$/.test(number)||seen.has(Number(number)))throw Error('第 '+i+' 行序号无效或重复，请保留唯一数字编号。');
    seen.add(Number(number));
    if(!name||name.length>160)throw Error('第 '+i+' 行名称为空或超过 160 字。');
    if(![fn,sub].every(v=>/^\d+$/.test(v)&&Number(v)<=65535))throw Error('第 '+i+' 行功能 ID 和子 ID 需为 0–65535 的十进制整数。');
    if(typeof row.getCell(5).value==='number'||!/^(?:[0-9a-fA-F]{2})+$/.test(hex))throw Error('第 '+i+' 行内容须为完整的 HEX 文本，请确认前导零未丢失。');
    const node=nodes.get(direction);
    if(!node)throw Error('第 '+i+' 行发送方向未知。');
    const payload=Buffer.concat([prefix,Buffer.from(hex,'hex')]);
    total+=payload.length;
    if(seen.size>10000||total>32*1024*1024)throw Error('B 令数量超过 10000 条或数据超过 32 MiB。');
    const key=number.padStart(4,'0'),leaf='B令/'+key+'.bin';
    payloads.set(leaf,payload);
    bins[leaf]={resource_id:'SW_XLSX_MENU_'+key,target_type:'standard',binary_payload_semantics:'command_payload',
      main_control_binding:{name,description,b_number:number,sunwise_control:{node,function_id:Number(fn),interface_id:Number(sub),unit_id:0},
        sha256:createHash('sha256').update(payload).digest('hex')}};
  });
  if(!payloads.size)throw Error('发送指令集没有可导入的 B 令。');
  const settings=Buffer.from(JSON.stringify({schema_version:'1.0',b_commands:true,bins}));
  if(settings.length>32*1024*1024)throw Error('B 令索引超过 32 MiB，请缩短备注。');
  return {settings,payloads};
}

export async function writeBWorkbook(rows:[string,Record<string,any>][],load:(key:string,sha:string)=>Promise<Buffer>){
  const {default:Excel}=await import('exceljs');
  const book=new Excel.Workbook();
  const sheet=book.addWorksheet('sheet1',{views:[{state:'frozen',ySplit:1}]});
  sheet.columns=headings.map((header,i)=>({header,width:[14,40,24,26,65,22,30][i]}));
  sheet.getColumn(1).numFmt=sheet.getColumn(5).numFmt='@';
  const all=rows.filter(([,row])=>bNumber(row.resource_id)).sort(([,a],[,b])=>Number(bNumber(a.resource_id))-Number(bNumber(b.resource_id)));
  if(!all.length)throw Error('该指令库没有保留编号的 B 令。');
  for(const [key,item] of all){
    const b=item.main_control_binding,c=b.sunwise_control;
    const payload=await load(key,b.sha256.toLowerCase());
    const dir=[...nodes].find(([,id])=>id===c.node)?.[0];
    if(!dir||c.unit_id!==0||payload.length<=3||!payload.subarray(0,3).equals(prefix)||payload.length>16386)
      throw Error('该 B 令无法无损导出到主控表格 '+key);
    sheet.addRow([b.b_number||bNumber(item.resource_id),b.name,c.function_id,c.interface_id,payload.subarray(3).toString('hex').toUpperCase(),dir,String(b.description??'')]);
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}
