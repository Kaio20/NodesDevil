export interface LayoutCard {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutCable {
  from: string;
  to: string;
  outputY?: number;
  inputY?: number;
}

interface Card extends LayoutCard {
  incoming: Cable[];
  outgoing: Cable[];
  column: number;
  order: number;
  columnSize: number;
  left: number;
  top: number;
}

interface Cable {
  from: Card;
  to: Card;
  outputY: number;
  inputY: number;
}

function arrangeComponent(component: Card[], gap: number) {
  const pending = new Map(component.map(card => [card, card.incoming.length]));
  const ordered = component.filter(card => !pending.get(card));
  for (const card of ordered) {
    for (const { to } of card.outgoing) {
      to.column = Math.max(to.column, card.column + 1);
      const remaining = pending.get(to)! - 1;
      pending.set(to, remaining);
      if (!remaining) ordered.push(to);
    }
  }
  if (ordered.length !== component.length) return component;

  // Place short side branches just before their first downstream card.
  for (let index = ordered.length - 1; index >= 0; index--) {
    const card = ordered[index];
    if (card.outgoing.length) card.column = Math.min(...card.outgoing.map(({ to }) => to.column - 1));
  }

  const columns: Card[][] = [];
  for (const card of component) (columns[card.column] ??= []).push(card);
  const updateOrder = (column: Card[]) => column.forEach((card, index) => {
    card.order = index;
    card.columnSize = column.length;
  });
  columns.forEach(updateOrder);
  // Use the order of connected cards and sockets to reduce crossings between columns.
  const orderByNeighbors = (column: Card[], upstream: boolean) => {
    const scores = new Map(column.map(card => {
      const links = upstream ? card.incoming : card.outgoing;
      const positions = links.map(cable => {
        const neighbor = upstream ? cable.from : cable.to;
        const port = upstream ? cable.outputY : cable.inputY;
        return (neighbor.order + port / neighbor.height) / neighbor.columnSize;
      });
      return [card, positions.length ? positions.reduce((sum, value) => sum + value, 0) / positions.length
        : (card.order + 0.5) / card.columnSize];
    }));
    column.sort((a, b) => scores.get(a)! - scores.get(b)!);
    updateOrder(column);
  };
  for (let index = columns.length - 1; index >= 0; index--) orderByNeighbors(columns[index], false);
  columns.forEach(column => orderByNeighbors(column, true));

  let left = 0;
  for (const column of columns) {
    let bottom = -Infinity;
    for (const card of column) {
      const main = card.incoming.sort((a, b) => a.inputY - b.inputY || b.from.column - a.from.column)[0];
      const top = main ? main.from.top + main.outputY - main.inputY : 0;
      card.left = left;
      card.top = Math.max(top, bottom + gap);
      bottom = card.top + card.height;
    }
    left += Math.max(...column.map(card => card.width)) + 2 * gap;
  }

  const anchorX = Math.min(...component.map(card => card.x));
  const anchorY = Math.min(...component.map(card => card.y));
  const top = Math.min(...component.map(card => card.top));
  return component.map(card => ({
    id: card.id, width: card.width, height: card.height, x: anchorX + card.left, y: anchorY + (card.top - top),
  }));
}

export function layoutNodes(cards: readonly LayoutCard[], cables: readonly LayoutCable[], selected: ReadonlySet<string>, gap: number) {
  const scope = new Set(selected);
  if (scope.size === 1) {
    const neighbors = new Map<string, string[]>();
    for (const { from, to } of cables) {
      if (!neighbors.has(from)) neighbors.set(from, []);
      if (!neighbors.has(to)) neighbors.set(to, []);
      neighbors.get(from)!.push(to);
      neighbors.get(to)!.push(from);
    }
    for (const id of scope) for (const neighbor of neighbors.get(id) ?? []) scope.add(neighbor);
  }

  const movable = new Map<string, Card>();
  const occupied: LayoutCard[] = [];
  for (const card of cards) {
    if (!scope.size || scope.has(card.id)) {
      movable.set(card.id, { ...card, incoming: [], outgoing: [], column: 0, order: 0, columnSize: 1, left: 0, top: 0 });
    } else {
      occupied.push(card);
    }
  }
  for (const cable of cables) {
    const from = movable.get(cable.from);
    const to = movable.get(cable.to);
    if (!from || !to) continue;
    const link = { from, to, outputY: cable.outputY ?? from.height / 2, inputY: cable.inputY ?? to.height };
    from.outgoing.push(link);
    to.incoming.push(link);
  }

  const components: Card[][] = [];
  const remaining = new Set(movable.values());
  for (const first of remaining) {
    remaining.delete(first);
    const component = [first];
    for (const card of component) {
      for (const neighbor of [...card.incoming.map(cable => cable.from), ...card.outgoing.map(cable => cable.to)]) {
        if (remaining.delete(neighbor)) component.push(neighbor);
      }
    }
    components.push(component);
  }
  // Give connected groups first use of their original area.
  components.sort((a, b) => Number(a.length === 1) - Number(b.length === 1));

  const positions = new Map<string, LayoutCard>();
  for (const component of components) {
    const arranged = arrangeComponent(component, gap);
    // Keep each group's internal alignment while making room around fixed or already placed cards.
    const blocked: { start: number; end: number }[] = [];
    for (const card of arranged) {
      for (const other of occupied) {
        if (other.x + other.width + gap <= card.x || card.x + card.width + gap <= other.x) continue;
        const end = other.y + other.height + gap - card.y;
        if (end > 0) blocked.push({ start: other.y - card.y - card.height - gap, end });
      }
    }
    let dy = 0;
    for (const { start, end } of blocked.sort((a, b) => a.start - b.start)) {
      if (start >= dy) break;
      dy = Math.max(dy, end);
    }
    for (const card of arranged) {
      const position = { ...card, y: card.y + dy };
      occupied.push(position);
      positions.set(card.id, position);
    }
  }
  return positions;
}
