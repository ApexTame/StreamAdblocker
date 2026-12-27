/** Rendered at build time. The content script fills in the count and the site. */
export function CardNotification({ mark }: { mark: string }) {
  return (
    <div className="ta-card" role="status">
      <span className="ta-card-mark" dangerouslySetInnerHTML={{ __html: mark }} />
      <span className="ta-card-text">
        <strong />
        <span />
      </span>
    </div>
  );
}
