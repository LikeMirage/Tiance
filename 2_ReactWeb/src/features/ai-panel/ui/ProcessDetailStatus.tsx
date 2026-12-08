export function ProcessDetailStatus({ error, retry }: { error?: string; retry: () => void }) {
  return <div className="chat-msg__tool-meta" role="status">
    {error ? <>{error} <button type="button" onClick={retry}>重试</button></> : "正在读取详情…"}
  </div>;
}
