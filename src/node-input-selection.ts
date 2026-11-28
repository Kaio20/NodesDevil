export function bindInputSelection(input: HTMLInputElement) {
  let firstPress: PointerEvent | undefined;
  const reset = () => { firstPress = undefined; };

  input.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    firstPress = document.activeElement === input ? undefined : event;
  });
  input.addEventListener("pointermove", event => {
    if (firstPress?.pointerId === event.pointerId &&
        Math.hypot(event.clientX - firstPress.clientX, event.clientY - firstPress.clientY) >= 4) reset();
  });
  input.addEventListener("pointercancel", reset);
  input.addEventListener("blur", reset);
  input.addEventListener("input", reset);

  input.addEventListener("focus", () => {
    if (!firstPress) input.select();
  });
  input.addEventListener("click", event => {
    // The browser places the caret during a pointer click, so select after it does.
    if (event.detail > 0 && firstPress && document.activeElement === input) input.select();
    reset();
  });
}
