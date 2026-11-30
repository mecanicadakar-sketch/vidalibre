export type CurrencyCode = 'USD' | 'PYG' | 'MXN' | 'EUR' | 'COP' | 'ARS';

export type OrderStatus =
  | 'pending_payment'
  | 'paid'
  | 'preparing'
  | 'shipped'
  | 'delivered'
  | 'cancelled';

export type PaymentMethod = 'stripe_card' | 'whatsapp_transfer' | 'cash_on_delivery';
export type PaymentStatus = 'unpaid' | 'paid' | 'refunded';

export interface PaymentCollectionDetails {
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  category: string;
  priceCents: number;
  currency: CurrencyCode;
  imageUrl: string;
  stock: number;
  active: boolean;
  sku?: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrderItem {
  productId: string;
  name: string;
  imageUrl: string;
  unitPriceCents: number;
  quantity: number;
  lineTotalCents: number;
}

export interface OrderStatusEvent {
  status: OrderStatus;
  label: string;
  timestamp: string;
  note?: string;
}

export interface BillingProfile {
  clientCode?: string;
  orderCode: string;
  billingDate: string;
  customerName: string;
  customerPhone: string;
  ruc: string;
  shippingAddress?: string;
  customerEmail?: string;
  locationUrl?: string;
  locationLat?: number;
  locationLng?: number;
}

export interface CustomerProfile {
  clientCode: string;
  customerName: string;
  customerPhone: string;
  ruc: string;
  shippingAddress?: string;
  customerEmail?: string;
  locationUrl?: string;
  locationLat?: number;
  locationLng?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Order {
  id: string;
  orderCode: string;
  clientCode?: string;
  billingDate?: string;
  customerName: string;
  customerPhone: string;
  ruc?: string;
  customerEmail?: string;
  shippingAddress: string;
  locationUrl?: string;
  locationLat?: number;
  locationLng?: number;
  notes?: string;
  items: OrderItem[];
  totalCents: number;
  currency: CurrencyCode;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  paymentReference?: string;
  managerId?: string;
  managerUid?: string;
  managerName?: string;
  managerCompany?: string;
  managerWhatsapp?: string;
  paymentDetails?: PaymentCollectionDetails;
  whatsappDispatched: boolean;
  timeline: OrderStatusEvent[];
  createdAt: string;
  updatedAt: string;
}

export interface StoreConfig {
  storeName: string;
  logoUrl?: string;
  whatsappNumber: string;
  currency: CurrencyCode;
  welcomeMessage: string;
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
  updatedAt: string;
}

export interface Manager {
  id: string;
  username?: string;
  hasPassword?: boolean;
  ownerEmail?: string;
  managerName: string;
  companyName: string;
  companyRuc?: string;
  logoUrl?: string;
  whatsappNumber: string;
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
  active: boolean;
  managerUid?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicManagerProfile {
  id: string;
  managerName: string;
  companyName: string;
  companyRuc?: string;
  logoUrl?: string;
  whatsappNumber: string;
  paymentAlias?: string;
  bankName?: string;
  bankAccountNumber?: string;
  bankAccountHolder?: string;
  managerUid?: string;
}

export type StaffTabRole = 'gerente' | 'personal' | 'admin';
export type SessionPersistenceMode = 'local' | 'session';

export interface AdminRoleInfo {
  role: 'super_admin' | 'manager' | 'personal';
  email: string;
  manager: Manager | null;
  staffName?: string;
  staffEmpresa?: string;
}

export interface IpCheckStatus {
  ip: string;
  ipDocId?: string;
  intentos: number;
  maxIntentos: number;
  bloqueado: boolean;
  bloqueadoHasta: string | null;
  minutosRestantes: number;
}

export interface IpSecurityRecord {
  id: string;
  ip: string;
  intentos: number;
  bloqueadoHasta?: string | null;
  ultimoFallo?: string;
  updatedAt: string;
}

export interface UsuarioSistemaRecord {
  id: string;
  role: StaffTabRole;
  username?: string;
  email?: string;
  nombre: string;
  empresa?: string;
  whatsappNumber?: string;
  managerId?: string;
  activa: boolean;
  licenciaActiva: boolean;
  uid?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LicenciaAccesoRecord {
  id: string;
  email: string;
  role: StaffTabRole;
  activa: boolean;
  nombre: string;
  empresa?: string;
  managerId?: string;
  updatedAt: string;
}

export interface WhatsAppMessageLog {
  id: string;
  direction: 'outbound' | 'inbound';
  phone: string;
  customerName?: string;
  message: string;
  deliveryMode: 'cloud_api' | 'deep_link' | 'webhook';
  orderId?: string;
  managerId?: string;
  timestamp: string;
}

export interface RealtimeNotification {
  id: string;
  title: string;
  body: string;
  orderId?: string;
  orderCode?: string;
  managerId?: string;
  role: 'admin' | 'customer';
  timestamp: string;
  read: boolean;
}

export interface IntegrationsStatus {
  whatsappCloudConfigured: boolean;
  stripeConfigured: boolean;
  webPushReady: boolean;
}

export interface WhatsAppCloudCredentialsStatus {
  configured: boolean;
  hasAccessToken: boolean;
  maskedToken: string | null;
  phoneNumberId: string;
  businessAccountId: string;
  verifyTokenConfigured: boolean;
  source: 'admin_panel' | 'env' | 'none';
  updatedAt?: string;
}

export type NotificationChannel = 'whatsapp' | 'browser' | 'email';

export type NotificationTopic =
  | 'newOrders'
  | 'statusUpdates'
  | 'paymentAlerts'
  | 'catalogPromos';

export interface ChannelToggles {
  whatsapp: boolean;
  browser: boolean;
  email: boolean;
}

export interface UserNotificationPreferences {
  uid: string;
  email: string;
  displayName?: string;
  whatsappNumber?: string;
  channels: Record<NotificationTopic, ChannelToggles>;
  updatedAt: string;
}

export interface NotificationDispatchLog {
  id: string;
  recipientEmail?: string;
  recipientPhone?: string;
  channel: NotificationChannel;
  topic: NotificationTopic;
  title: string;
  body: string;
  status: 'sent' | 'logged' | 'skipped_by_preference';
  timestamp: string;
}

export interface CustomerOrderSummary extends Order {
  trackingToken: string;
  trackingUrl: string;
}

