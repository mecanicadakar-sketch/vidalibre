# Security Specification & Payload-First TDD

## 1. Data Invariants
1. **Authenticated-Only Catalog & Store Access**: Only verified authenticated users (`isVerifiedEmail()`) can read active products or store configuration, and only verified admins (`isAdmin()`) can create, edit, or delete products or store configuration.
2. **PII Isolation (`orders` & `customers`)**: Customer orders and customer profiles contain PII (`customerPhone`, `customerEmail`, `ruc`, `shippingAddress`). Unauthenticated users and non-owners cannot `get` or `list` other users' orders or customer profiles.
3. **Immutable Ownership & Timestamps**: `ownerUid`, `clientCode`, and `createdAt` cannot change after document creation. `createdAt` and `updatedAt` must match `request.time`.
4. **Action-Based Updates & Terminal State Locking**: Non-admin order owners can only cancel an order while it is in `pending_payment` via `affectedKeys().hasOnly(['status', 'updatedAt'])`. Terminal statuses (`delivered`, `cancelled`) are locked against non-admin modifications. Non-admin customer owners can only edit their billing contact fields via `affectedKeys().hasOnly(...)`.
5. **No Shadow Fields or Oversized Strings**: Every `create` validates exact required + allowed keys (`hasAll` + `hasOnly`) and enforces `.size()` limits on all strings and bounded arrays.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. **Unauthenticated Product Creation & Read**: Anonymous client attempts `setDoc('/products/p1', ...)` or `getDoc('/products/p1')` -> Denied.
2. **Shadow Field Injection on Product**: Non-admin or admin sends extra field `isFeaturedHack: true` -> Denied by `hasOnly`.
3. **Oversized ID Poisoning**: Request uses 1,500-character `productId` or invalid characters `../admin` -> Denied by `isValidId()`.
4. **Email Spoofing Without Verification**: User token has `email == 'mecanicadakar@gmail.com'` with `email_verified: false` -> Denied by `isVerifiedEmail()`.
5. **Self-Assigned Admin Escalation**: Non-admin user attempts `setDoc('/admins/' + uid, { uid, email })` -> Denied.
6. **PII Order/Customer Scrape (`list` without owner filter)**: Signed-in customer runs `getDocs(collection(db, 'orders'))` or `getDocs(collection(db, 'customers'))` without `where('ownerUid', '==', uid)` -> Denied by `resource.data.ownerUid == request.auth.uid`.
7. **Cross-Tenant Order/Customer Get**: Customer B attempts `getDoc('/orders/order_owned_by_A')` or `getDoc('/customers/CLI-AAAAAA')` -> Denied.
8. **Client-Spoofed `ownerUid`**: Customer A creates an order or customer record with `ownerUid: 'customer_B'` -> Denied by `incoming().ownerUid == request.auth.uid`.
9. **Payment Bypass on Create**: Non-admin customer creates an order with `status: 'paid'` or `paymentStatus: 'paid'` -> Denied.
10. **Client-Forged Timestamp**: Client sends `createdAt: Timestamp.fromDate(new Date(2020, 0, 1))` instead of `serverTimestamp()` -> Denied by `incoming().createdAt == request.time`.
11. **Terminal State Tampering**: Customer attempts to change a `delivered` order back to `pending_payment` -> Denied by terminal lock.
12. **Notification Hijacking**: Non-admin user attempts to create a notification targeting another user or modify `body` on their notification -> Denied by `affectedKeys().hasOnly(['read'])`.
