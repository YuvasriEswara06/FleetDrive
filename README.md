# FleetDrive — Real-Time Urban Logistics & Dynamic Route Optimization

A full-stack urban logistics driver, dispatcher, and **dynamic route-optimization platform** built with **Expo (React Native)**, **Express 5 + TypeScript**, **PostgreSQL (Drizzle ORM)**, **RFC 6455 WebSockets**, and **Leaflet / OSRM**. Combines a mobile-first driver app and live dispatcher console with two route-optimization engines: a **D-TSPTW 2-Opt Dynamic Insertion engine** (`server/ai-optimizer.ts`) and **SPID-TW+**, a **time-dependent, chance-constrained heterogeneous-fleet optimizer** (`server/spid-optimizer.ts`).

---

## Route Optimization & Verified Benchmarks

### 1. D-TSPTW 2-Opt Dynamic Insertion (`server/ai-optimizer.ts`)

Verified via `npx tsx tests/test-ai.ts` using live OSRM road distance/duration matrices (`osrm_live`, `1,253` polyline points):

| Strategy | Total Distance | Duration | Urgent Stop # | Urgent Wait | SLA Violations | Penalty |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Naive Append | `61.53 km` | `89 min` | Stop #6 | `86 min` | `1` | `688` |
| Immediate Detour | `50.44 km` | `79 min` | Stop #1 | `4 min` | `0` | `0` |
| **AI 2-Opt Dynamic Insertion** | **`46.33 km`** | **`73 min`** | **Stop #3** | **`26 min`** | **`0`** | **`0`** |

- **vs. Naive Append:** **`15.2 km` (`24.7%`)** distance saved, **`16 min` (`18%`)** duration saved, and **`100%`** SLA tardiness penalty reduction.

### 2. SPID-TW+ Chance-Constrained Heterogeneous Fleet Optimizer (`server/spid-optimizer.ts`)

Models a heterogeneous Chennai EV fleet (**Tata Ace EV Van**, capacity `8`, congestion amplitude `A = 0.8`, `cv = 0.20` vs. **Ather Cargo EV Bike**, capacity `3`, `A = 0.4`, `cv = 0.15`):

- **Time-dependent congestion:** $g(t) = 1.0 + A \exp\bigl(-((t - t_p)/w)^2\bigr)$
- **Accumulated travel-time variance propagation:** $V_k = V_{k-1} + (c_v \mu)^2$
- **Chance-constrained feasibility ($z_{95} = 1.645$):** $t_k + z\sqrt{V_k} + \text{margin} \le l_k$
- **Multi-objective scoring & Variant E ejection:** Balances travel distance/time, **ETA stability** ($w_3 \sum |\text{ETA}_{\text{new}} - \text{ETA}_{\text{old}}|$), **slack opportunity cost** ($w_4 \rho \Delta\text{slack}$), and **cross-vehicle ejection** (offloading uncollected stops across drivers to preserve SLA feasibility).
- **Analytical SLA breach risk:** Worst-case stop exceedance probability $\max_k \bigl(1 - \Phi((l_k - \mu_k)/\sigma_k)\bigr)$ computed directly from propagated variance $V_k$ via an `erf` approximation (error `< 1.5e-7`).
- **4-Strategy comparative framework:** Variant `A` (plain insertion), `Am5` (5-min fixed buffer), `B` (Gaussian chance-constrained), and `E` (full SPID-TW+ with stability, slack pricing, and cross-vehicle ejection).

**Verification (`npx tsx tests/test-spid.ts` & `npx tsx tests/verify-scenarios.ts`):**
- **`15 / 15`** unit and integration assertions passing in `tests/test-spid.ts` (congestion curves, variance monotonicity, degenerate `cv = 0` check, prefix-min slack, chance-constrained rejection, cross-vehicle ejection, dual OSRM polylines).
- **5 Chennai multi-scenario checks (`tests/verify-scenarios.ts`):**
  - *Scenario 1 (T. Nagar, 35 min SLA):* Assigned **Van**, Stop #2/4, direct insertion, `0.0%` worst-case risk (`100.0%` confidence), `±5.9 min` ETA shift.
  - *Scenario 2 (Adyar Coastal, 30 min SLA):* Assigned **Bike**, Stop #1/2, **cross-vehicle ejection triggered** (*Meena Venkatesh* offloaded from Bike → Van), `2.4%` worst-case risk (`97.6%` confidence), `±2.0 min` ETA shift.
  - *Scenario 3 (Alwarpet, 18 min SLA):* Assigned **Van**, Stop #2/4, direct insertion, `0.0%` worst-case risk, `±11.3 min` ETA shift.
  - *Scenario 4 (Anna Nagar, 45 min SLA):* Assigned **Van**, Stop #3/4, direct insertion, `3.7%` worst-case risk (`96.3%` confidence), `±2.1 min` ETA shift.
  - *Scenario 5 (Mylapore, Bike at 3/3 capacity):* Capacity defense routes order to **Van**, Stop #2/4, `0.0%` worst-case risk, `±28.6 min` ETA shift.

> *Note:* Earlier versions returned fixed placeholder SLA risk constants in the comparative summary display. Those were replaced with the exact analytical Gaussian CDF computed from each final route's propagated variance `V_k`.

---

## Real-Time Architecture & Key Points

| Welcome & Login | Home Dashboard | Map Navigation |
|---|---|---|
| Gradient welcome screen with "Get Started" | Order list with En Route (LIVE), Upcoming, Completed sections | Interactive Leaflet map with markers, slide-up order details |

| Delivery Proof | Fuel Log | Profile |
|---|---|---|
| Upload photo proof or report exception with category | Upload fuel receipt or report complaint | Vehicle info, attendance calendar, overtime, pay stats |

## Features

### Authentication
- Login / Sign Up flow with backend validation
- Session persistence via AsyncStorage
- Driver Account: Register via Sign Up or use seeded driver account
- Pre-seeded driver profile based in Chennai, Tamil Nadu

### Home Dashboard
- Categorized order list: **En Route** (with LIVE badge), **Upcoming**, **Past Completed**
- Expandable order cards with delivery details (ETA, package ID, weight, time window)
- Fuel and break request toggle icons with animated toast notifications
- Driver name and status display

### Map View
- Interactive **Leaflet map** rendered via WebView (native) / iframe (web) with OpenStreetMap tiles
- Custom markers: blue (driver), red (en route orders), yellow (upcoming), orange (fuel stops)
- Animated route polyline visualization across Chennai
- Slide-up bottom sheet with current order details, "Arrived" button, and fuel stop access
- Sidebar menu with profile, settings, and logout

### Delivery Proof & Exception Reporting
- Upload delivery proof photo via device camera/gallery
- Report exceptions with selectable categories (Customer Unavailable, Wrong Address, Damaged Package, Access Denied, Other)
- Notes/description text field
- Animated confirmation popup showing submission summary (type, category, photo status, notes)
- Auto-redirect to home after submission

### Fuel Log & Complaints
- Upload fuel receipt or meter reading photo
- Report fuel station complaints
- Notes field for additional details
- Animated confirmation popup with submission details
- Auto-redirect to home after submission

### Notifications
- Swipeable notification cards (acknowledge / dismiss)
- Color-coded notification types (order update, system alert, dispatch)

### HR & Operations Forms
- **Leave Application**: date selection, reason category dropdown, notes
- **Overtime Request**: time input, reason, notes

### Profile
- Driver and vehicle information (name, employee ID, vehicle number, type, fuel, capacity)
- Collapsible attendance calendar with color-coded status dots
- Overtime hours with visual progress bars
- Break history log
- Weekly pay summary

### Real-Time Interactions (Simulated)
- **Voice Bot FAB**: floating action button simulating voice-based dispatch communication
- **Urgent Order Overlay**: auto-triggered overlay demonstrating real-time urgent dispatch notifications

## Tech Stack

### Frontend
| Technology | Purpose |
|---|---|
| Expo SDK 54 | React Native framework |
| expo-router | File-based navigation |
| React Context | Global state management |
| TanStack React Query | Server state / data fetching |
| react-native-reanimated | Animations (pulse, slide, shimmer) |
| react-native-gesture-handler | Swipe gestures |
| Leaflet + OpenStreetMap | Interactive map (via WebView/iframe) |
| expo-image-picker | Camera/gallery photo capture |
| expo-haptics | Tactile feedback |
| @expo/vector-icons | Feather & Ionicons icon sets |
| Inter font family | Typography (400, 500, 600, 700 weights) |

### Backend
| Technology | Purpose |
|---|---|
| Express 5 | HTTP server |
| TypeScript | Type-safe server code |
| Drizzle ORM | Database queries & schema |
| PostgreSQL | Data persistence |
| Zod | Runtime validation |

## Project Structure

```
fleetdrive/
├── app/                          # Expo Router screens
│   ├── _layout.tsx               # Root layout with auth guards & providers
│   ├── welcome.tsx               # Welcome / landing screen
│   ├── login.tsx                 # Login screen
│   ├── signup.tsx                # Sign up screen
│   ├── delivery-proof.tsx        # Delivery proof & exception screen
│   ├── fuel-log.tsx              # Fuel log & complaint screen
│   ├── profile.tsx               # Driver profile screen
│   ├── settings.tsx              # Settings screen
│   ├── urgent-order.tsx          # Urgent order details
│   ├── exception.tsx             # Exception reporting
│   └── (tabs)/                   # Tab navigation
│       ├── _layout.tsx           # Tab bar configuration
│       ├── index.tsx             # Home - order dashboard
│       ├── map.tsx               # Map view with bottom sheet
│       ├── notifications.tsx     # Notification center
│       └── forms.tsx             # HR forms (leave/overtime)
├── components/                   # Reusable components
│   ├── LeafletMap.tsx            # Leaflet map component
│   ├── VoiceBotFAB.tsx           # Voice bot floating button
│   ├── UrgentOverlay.tsx         # Urgent order overlay
│   ├── OrderCard.tsx             # Order card component
│   ├── ErrorBoundary.tsx         # Error boundary wrapper
│   ├── ErrorFallback.tsx         # Error fallback UI
│   └── KeyboardAwareScrollViewCompat.tsx
├── lib/                          # Utilities & state
│   ├── app-context.tsx           # Global app state (orders, notifications)
│   ├── auth-context.tsx          # Authentication state & API calls
│   ├── mock-data.ts              # Chennai-specific mock data
│   └── query-client.ts           # React Query client & API helpers
├── constants/
│   └── colors.ts                 # Design system colors
├── shared/
│   └── schema.ts                 # Drizzle ORM schema (shared types)
├── server/                       # Express backend
│   ├── index.ts                  # Server entry point
│   ├── routes.ts                 # API route definitions
│   ├── storage.ts                # Database storage layer
│   ├── db.ts                     # Database connection
│   └── templates/
│       └── landing-page.html     # Static landing page
├── app.json                      # Expo configuration
├── package.json                  # Dependencies & scripts
├── drizzle.config.ts             # Drizzle ORM config
└── tsconfig.json                 # TypeScript config
```

## Getting Started

### Prerequisites
- Node.js 18+
- PostgreSQL database
- Expo Go app (for mobile testing)

### Installation

1. Clone the repository:
```bash
git clone <repository-url>
cd fleetdrive
```

2. Install dependencies:
```bash
npm install
```

3. Set up environment variables:
```bash
DATABASE_URL=postgresql://user:password@host:port/database
SESSION_SECRET=your-session-secret
```

4. Push the database schema:
```bash
npm run db:push
```

5. Start the backend server:
```bash
npm run server:dev
```

6. Start the Expo development server (in a separate terminal):
```bash
npm run expo:dev
```

### Testing the App

- **Web**: Open `http://localhost:8081` in your browser
- **Mobile**: Scan the QR code from the Expo dev server using the Expo Go app
- **Dispatcher Portal**: Open `http://localhost:5000/dispatcher` in your browser
- **Driver Login**: Sign up a new driver account or log in with the configured credentials

### Demo videos 
https://drive.google.com/drive/folders/1AX9AmM9l8YoSfWFwdXc9gYm_2xWCLzYq?usp=sharing

## API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/login` | Authenticate user with username/password |
| POST | `/api/auth/signup` | Register new driver account |



## License

MIT License
