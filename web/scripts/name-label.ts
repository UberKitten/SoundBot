/** Breaks are UTF-16 offsets into the unchanged command name. */
export function renderNameLabel(
  label: HTMLElement,
  { name, name_breaks }: { name: string; name_breaks?: number[] }
) {
  label.title = name;
  if (!name_breaks?.length) {
    label.textContent = name;
    return;
  }

  let start = 0;
  for (const end of name_breaks) {
    label.appendChild(document.createTextNode(name.slice(start, end)));
    const opportunity = document.createElement("span");
    opportunity.appendChild(document.createElement("wbr"));
    label.appendChild(opportunity);
    start = end;
  }
  label.appendChild(document.createTextNode(name.slice(start)));
}
