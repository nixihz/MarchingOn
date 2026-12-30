import { useRef, useState } from 'react';
import { Copy } from 'lucide-react';

export function AgentCheck({ projectId }: { projectId: string }) {
  const [result, setResult] = useState<'idle' | 'copied' | 'manual'>('idle');
  const prompt = useRef<HTMLTextAreaElement>(null);
  const instruction = `请只读核对当前会话的 MarchingOn 连接。预期项目 ID 为 ${projectId}。
先核对仓库 AGENTS.md 声明。声明冲突或连接不唯一时停下核对，不猜测项目。只用当前连接，不换实例、不签发令牌、不写入。
列出宿主实际可见的工具。调用 discover_workflows，project 传上述 ID，goal 传「分析需求影响」。核对返回的正式项目 ID 和 connection.instance、mode、roles、permissions。项目不符立即停止。
区分完整工具、只有三项手册工具的只读模式和宿主限制。仅当实际可见 record_progress 且 canRecordProgress 为 true 时才报告允许记录。未提供的状态写未知，不试写。
报告 gaps。唯一命中时用 get_workflow 读取对应版本，按 manualVersion 用 get_mono_entry 核对各引用状态。缺资料或流程请维护者补充并重新试读。
只报告实例、项目、工具、权限、版本、缺口和下一步，不输出令牌、请求头、配置或原文。不可达先检查服务与端口，401 核对原凭据，无法访问请核对项目声明并联系负责人确认权限。恢复后在原连接重试。`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(instruction);
      setResult('copied');
    } catch {
      setResult('manual');
      prompt.current?.focus();
      prompt.current?.select();
    }
  }

  return <section className="mo-check" aria-label="当前 Agent 核对">
    <h2>在当前 Agent 核对连接</h2>
    <p>将指令粘贴到使用项目的会话中。只有客户端能核对实际工具、项目与权限。</p>
    <textarea ref={prompt} readOnly rows={5} aria-label="只读核对指令" value={instruction} />
    <button type="button" className="button" onClick={copy}><Copy />{result === 'manual' ? '重试复制' : '复制核对指令'}</button>
    <p role="status">{result === 'copied' ? '指令已复制，请在当前 Agent 运行并核对结果。'
      : result === 'manual' ? '无法自动复制。请手动复制已选中的指令，或重试。' : ''}</p>
    <details><summary>连接异常时如何恢复</summary>
      <p>无法连接时，核对服务地址、端口和网络。401 表示需要核对原令牌是否过期或撤销。切勿发送凭据。</p>
      <p>无法读取项目时，请核对仓库声明并联系项目负责人确认权限。只有手册工具时，检查是否使用了 --mono。恢复后在原连接重试。</p>
    </details>
  </section>;
}
