import { Component, type ErrorInfo, type ReactNode } from "react";
import type { VisualizationLabels } from "./visualization-labels";

/** uXTt → EvBl.w → OU2K resets render state; Try again does not reread or reload. */
export class VisualizationFrameBoundary extends Component<{
  resetKey: string | null;
  labels: VisualizationLabels;
  diagnostic: (operation: string, error: unknown) => void;
  children: ReactNode;
}, { error: Error | null }> {
  state = { error: null as Error | null };
  private connectedResetKey = this.props.resetKey;
  componentDidMount() { this.resetForChangedKey(); }
  componentDidUpdate() { this.resetForChangedKey(); }
  private resetForChangedKey() {
    const previous = this.connectedResetKey;
    this.connectedResetKey = this.props.resetKey;
    if (this.state.error !== null && previous !== this.props.resetKey) this.resetError();
  }
  componentDidCatch(error: Error, { componentStack }: ErrorInfo) {
    const failure = error instanceof Error ? error : Error(String(error));
    this.props.diagnostic("visualization_sandbox.render_failed", {
      boundaryName: "VisualizationSandbox", error: failure, componentStack: componentStack ?? "",
    });
    this.setState({ error: failure });
  }
  private resetError = () => this.setState({ error: null });
  render() {
    if (this.state.error === null) return this.props.children;
    return <div className="mc-visualization-render-error">
      <div className="mc-visualization-render-error-title">{this.props.labels.renderErrorTitle}</div>
      <button type="button" className="mc-visualization-retry-render" onClick={this.resetError}>{this.props.labels.tryAgain}</button>
    </div>;
  }
}
