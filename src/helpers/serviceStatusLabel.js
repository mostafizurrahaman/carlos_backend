// Human-readable labels for service status values used in push / in-app notifications.
// Raw enum values ("arrived_destination", "confirm_downloaded", ...) used to be
// interpolated straight into the English and Spanish messages.
const LABELS = {
  pending: { eng: "Pending", span: "Pendiente" },
  accepted: { eng: "Accepted", span: "Aceptado" },
  rescheduled: { eng: "Rescheduled", span: "Reprogramado" },
  "pick-up": { eng: "Pick-up", span: "Recolección" },
  "in-progress": { eng: "In progress", span: "En proceso" },
  completed: { eng: "Completed", span: "Completado" },
  cancel: { eng: "Cancelled", span: "Cancelado" },
  declined: { eng: "Declined", span: "Rechazado" },
  arrived: { eng: "Partner arrived", span: "Socio llegó" },
  confirm_arrived: { eng: "Arrival confirmed", span: "Llegada confirmada" },
  goods_loaded: { eng: "Goods loaded", span: "Mercancía cargada" },
  confirm_goods_loaded: { eng: "Loading confirmed", span: "Carga confirmada" },
  "start-trip": { eng: "Trip started", span: "Viaje iniciado" },
  arrived_destination: { eng: "Arrived at destination", span: "Llegó al destino" },
  confirm_arrived_destination: { eng: "Arrival at destination confirmed", span: "Llegada al destino confirmada" },
  downloaded: { eng: "Goods unloaded", span: "Mercancía descargada" },
  confirm_downloaded: { eng: "Unloading confirmed", span: "Descarga confirmada" },
  delivered: { eng: "Delivered", span: "Entregado" },
  "delivery-confirmed": { eng: "Delivery confirmed", span: "Entrega confirmada" },
};

const statusLabel = (status, lang = "eng") =>
  LABELS[status]?.[lang] || String(status || "").replace(/[_-]/g, " ");

module.exports = { statusLabel };
