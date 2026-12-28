/**
 * Puts every turning spinner on one beat. They start at different moments, so without this six of them step at six
 * different moments and the window is drawn again for each one. Together they cost as much as one.
 */
export function keepSpinnersInStep(doc: Document): () => void {
  const onStart = (event: AnimationEvent) => {
    if (event.animationName !== "bridge-spin" || !(event.target instanceof Element)) return;
    for (const animation of event.target.getAnimations()) {
      if ((animation as CSSAnimation).animationName === "bridge-spin") animation.startTime = 0;
    }
  };
  doc.addEventListener("animationstart", onStart);
  return () => doc.removeEventListener("animationstart", onStart);
}
