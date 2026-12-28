/** The expanded InlineDiff is rendered into its real open ShadowRoot. */
export function diffRenderContainer(container: ParentNode): HTMLElement {
  return container.querySelector(".inline-diff-render-scope")!.shadowRoot!.firstElementChild as HTMLElement;
}

export function queryAllDiffElements<ElementType extends Element = Element>(container: ParentNode, selector: string): ElementType[] {
  return [...container.querySelectorAll(".inline-diff-render-scope")]
    .flatMap(host => [...host.shadowRoot!.querySelectorAll<ElementType>(selector)]);
}
