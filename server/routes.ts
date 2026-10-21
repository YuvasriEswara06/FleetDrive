import type { Express } from "express";
import { createServer, type Server } from "node:http";
import { storage } from "./storage";
import { seedDatabase, resetDatabase } from "./seed";
import { geocodeAddress, getRoadMatrix, getRoadPolyline } from "./osm-client";
import { optimizeRouteWithBenchmark } from "./ai-optimizer";
import { optimizeHeterogeneousFleet, HETEROGENEOUS_FLEET } from "./spid-optimizer";
import { wsManager } from "./websocket";
import {
  generateToken,
  verifyToken,
  authenticateToken,
  hashPassword,
  verifyPassword,
  type AuthenticatedRequest,
} from "./auth";

export async function registerRoutes(app: Express): Promise<Server> {
  // Auto-seed on startup if needed
  seedDatabase().catch((e) => console.error("Auto-seed error:", e));

  // ==========================================
  // AUTHENTICATION ROUTES (JWT & Cryptographic Security)
  // ==========================================
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ error: "BAD_REQUEST", message: "Username and password are required" });
      }

      const user = await storage.getUserByUsername(username);
      if (!user || !verifyPassword(password, user.password)) {
        return res.status(401).json({ error: "UNAUTHORIZED", message: "Invalid username or password" });
      }

      const token = generateToken(user);
      const { password: _, ...safeUser } = user;
      return res.json({
        token,
        tokenType: "Bearer",
        expiresIn: "4h",
        user: safeUser,
      });
    } catch (error) {
      console.error("Login error:", error);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Internal server error" });
    }
  });

  app.post("/api/auth/signup", async (req, res) => {
    try {
      const { username, password, name, role, companyName, employeeId } = req.body;
      if (!username || !password) {
        return res.status(400).json({ error: "BAD_REQUEST", message: "Username and password are required" });
      }

      const existing = await storage.getUserByUsername(username);
      if (existing) {
        return res.status(409).json({ error: "CONFLICT", message: "Username already taken" });
      }

      const hashedPassword = hashPassword(password);
      const user = await storage.createUser({
        username,
        password: hashedPassword,
        name: name || username,
        role: role || "driver",
        companyName: companyName || "",
        employeeId: employeeId || "",
      });

      const token = generateToken(user);
      const { password: _, ...safeUser } = user;
      return res.status(201).json({
        token,
        tokenType: "Bearer",
        expiresIn: "4h",
        user: safeUser,
      });
    } catch (error) {
      console.error("Signup error:", error);
      return res.status(500).json({ error: "INTERNAL_ERROR", message: "Internal server error" });
    }
  });

  // Verify active JWT token endpoint (for Postman / testing)
  app.get("/api/auth/verify", authenticateToken, (req: AuthenticatedRequest, res) => {
    return res.json({
      valid: true,
      user: req.user,
      message: "Cryptographic JWT token successfully verified via HMAC-SHA256",
    });
  });

  app.get("/api/auth/user/:id", async (req, res) => {
    try {
      const user = await storage.getUser(req.params.id);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      const { password: _, ...safeUser } = user;
      return res.json({ user: safeUser });
    } catch (error) {
      return res.status(500).json({ message: "Internal server error" });
    }
  });

  app.put("/api/auth/user/:id", async (req, res) => {
    try {
      const { name, vehicleNo, vehicleType, fuelType, capacity, phoneNo } = req.body;
      const user = await storage.updateUser(req.params.id, {
        name,
        vehicleNo,
        vehicleType,
        fuelType,
        capacity,
        phoneNo,
      });
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      const { password: _, ...safeUser } = user;
      return res.json({ user: safeUser });
    } catch (error) {
      return res.status(500).json({ message: "Internal server error" });
    }
  });

  // ==========================================
  // ORDERS MANAGEMENT ROUTES
  // ==========================================
  app.get("/api/orders", async (_req, res) => {
    try {
      const orders = await storage.getOrders();
      return res.json({ orders });
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch orders" });
    }
  });

  app.get("/api/orders/:id", async (req, res) => {
    try {
      const order = await storage.getOrder(req.params.id);
      if (!order) return res.status(404).json({ message: "Order not found" });
      return res.json({ order });
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch order" });
    }
  });

  app.post("/api/orders", async (req, res) => {
    try {
      const order = await storage.createOrder(req.body);
      return res.status(201).json({ order });
    } catch (error) {
      return res.status(400).json({ message: "Failed to create order" });
    }
  });

  app.patch("/api/orders/:id/status", async (req, res) => {
    try {
      const { status } = req.body;
      const updated = await storage.updateOrder(req.params.id, {
        status,
        ...(status === "completed" ? { completedAt: new Date().toISOString() } : {}),
      });
      if (!updated) return res.status(404).json({ message: "Order not found" });
      return res.json({ order: updated });
    } catch (error) {
      return res.status(500).json({ message: "Failed to update order status" });
    }
  });

  // ==========================================
  // LIVE OPENSTREETMAP & OSRM ROUTES
  // ==========================================
  app.get("/api/osm/geocode", async (req, res) => {
    try {
      const query = (req.query.q as string) || "";
      if (!query.trim()) {
        return res.status(400).json({ message: "Query parameter q is required" });
      }
      const result = await geocodeAddress(query);
      return res.json(result);
    } catch (error) {
      return res.status(500).json({ message: "Geocoding failed" });
    }
  });

  app.post("/api/osm/matrix", async (req, res) => {
    try {
      const { points } = req.body; // Array of { lat, lng }
      if (!Array.isArray(points) || points.length === 0) {
        return res.status(400).json({ message: "points array is required" });
      }
      const matrix = await getRoadMatrix(points);
      return res.json(matrix);
    } catch (error) {
      return res.status(500).json({ message: "Matrix calculation failed" });
    }
  });

  app.post("/api/osm/route", async (req, res) => {
    try {
      const { points } = req.body; // Array of { lat, lng }
      if (!Array.isArray(points) || points.length < 2) {
        return res.status(400).json({ message: "At least 2 points required" });
      }
      const polyline = await getRoadPolyline(points);
      return res.json({ polyline });
    } catch (error) {
      return res.status(500).json({ message: "Route polyline calculation failed" });
    }
  });

  // ==========================================
  // AI DYNAMIC ROUTE OPTIMIZATION ROUTES (AI Focus)
  // ==========================================
  app.post("/api/optimize", async (req, res) => {
    try {
      const { driverId = "driver1", driverLat, driverLng, urgentOrderId, urgentOrder } = req.body;

      // 1. Determine driver location
      let driverLocation = { lat: 13.0382, lng: 80.2466 }; // default Teynampet
      if (typeof driverLat === "number" && typeof driverLng === "number") {
        driverLocation = { lat: driverLat, lng: driverLng };
      } else {
        const telemetry = await storage.getDriverTelemetry(driverId);
        if (telemetry) {
          driverLocation = { lat: telemetry.lat, lng: telemetry.lng };
        }
      }

      // 2. Fetch all orders
      const orders = await storage.getOrders();

      // 3. Resolve urgent order if provided
      let targetUrgentOrder = urgentOrder;
      if (!targetUrgentOrder && urgentOrderId) {
        targetUrgentOrder = orders.find((o) => o.id === urgentOrderId);
      }

      // 4. Run AI 2-Opt & Benchmark Engine
      const result = await optimizeRouteWithBenchmark(driverLocation, orders, targetUrgentOrder);
      return res.json(result);
    } catch (error) {
      console.error("[AI Optimize] Optimization failed:", error);
      return res.status(500).json({ message: "Route optimization failed", error: String(error) });
    }
  });

  app.post("/api/optimize/apply", async (req, res) => {
    try {
      const { orderedOrderIds, driver1Orders, driver2Orders, strategy = "spid_tw_plus" } = req.body;

      // Handle multi-driver updates (including ejections)
      if (Array.isArray(driver1Orders)) {
        for (let i = 0; i < driver1Orders.length; i++) {
          await storage.updateOrder(driver1Orders[i], { sequenceOrder: i + 1, driverId: "driver1" });
        }
      }

      if (Array.isArray(driver2Orders)) {
        for (let i = 0; i < driver2Orders.length; i++) {
          await storage.updateOrder(driver2Orders[i], { sequenceOrder: i + 1, driverId: "driver2" });
        }
      }

      // Legacy single-array fallback
      if (Array.isArray(orderedOrderIds) && !driver1Orders && !driver2Orders) {
        for (let i = 0; i < orderedOrderIds.length; i++) {
          await storage.updateOrder(orderedOrderIds[i], { sequenceOrder: i + 1 });
        }
      }

      const updatedOrders = await storage.getOrders();

      // Broadcast sequence update to Driver App and Dispatcher via WebSocket
      wsManager.broadcastToAll({
        type: "ROUTE_RESEQUENCED",
        data: {
          strategy,
          orderedOrderIds,
          driver1Orders,
          driver2Orders,
          timestamp: new Date().toISOString(),
        },
      });

      return res.json({
        message: "Route resequenced and broadcast to clients successfully",
        orders: updatedOrders,
      });
    } catch (error) {
      console.error("[AI Optimize] Apply sequence failed:", error);
      return res.status(500).json({ message: "Failed to apply sequence" });
    }
  });

  // Dedicated SPID-TW+ Heterogeneous Multi-Driver Endpoint
  app.post("/api/optimize/spid", async (req, res) => {
    try {
      const { urgentOrderId, urgentOrder, preferredDriver = "auto" } = req.body;

      // 1. Resolve Driver 1 and Driver 2 Live Telemetry
      const [d1Telemetry, d2Telemetry] = await Promise.all([
        storage.getDriverTelemetry("driver1"),
        storage.getDriverTelemetry("driver2"),
      ]);

      const driver1Location = d1Telemetry
        ? { lat: d1Telemetry.lat, lng: d1Telemetry.lng }
        : { lat: 13.0382, lng: 80.2466 }; // Teynampet default

      const driver2Location = d2Telemetry
        ? { lat: d2Telemetry.lat, lng: d2Telemetry.lng }
        : { lat: 13.0067, lng: 80.2575 }; // Mylapore default

      // 2. Fetch all orders
      const orders = await storage.getOrders();

      // 3. Resolve Urgent Order & Live Geocode Address
      let targetUrgentOrder = urgentOrder;
      if (!targetUrgentOrder && urgentOrderId) {
        targetUrgentOrder = orders.find((o) => o.id === urgentOrderId);
      }

      if (targetUrgentOrder && targetUrgentOrder.address) {
        const addrLower = targetUrgentOrder.address.toLowerCase();
        const isDefaultCoords = targetUrgentOrder.lat === 13.0418 && targetUrgentOrder.lng === 80.2341;
        const isPanagal = addrLower.includes("panagal") || addrLower.includes("t. nagar") || addrLower.includes("t nagar");
        if (!targetUrgentOrder.lat || !targetUrgentOrder.lng || (isDefaultCoords && !isPanagal)) {
          try {
            const geo = await geocodeAddress(targetUrgentOrder.address);
            targetUrgentOrder.lat = geo.lat;
            targetUrgentOrder.lng = geo.lng;
          } catch (e) {
            console.warn("[SPID Geocode fallback]:", e);
          }
        }
      }

      // 4. Run Full SPID-TW+ Multi-Vehicle Optimization & 4-Way Benchmark
      const result = await optimizeHeterogeneousFleet(
        driver1Location,
        driver2Location,
        orders,
        targetUrgentOrder,
        preferredDriver
      );

      return res.json(result);
    } catch (error) {
      console.error("[SPID-TW+ Optimize] Optimization failed:", error);
      return res.status(500).json({ message: "SPID-TW+ optimization failed", error: String(error) });
    }
  });

  // Fleet Drivers Roster & Status Endpoint
  app.get("/api/fleet/drivers", async (_req, res) => {
    try {
      const [d1Telemetry, d2Telemetry, allOrders] = await Promise.all([
        storage.getDriverTelemetry("driver1"),
        storage.getDriverTelemetry("driver2"),
        storage.getOrders(),
      ]);

      const d1ActiveCount = allOrders.filter(
        (o) => o.driverId === "driver1" && o.status !== "completed"
      ).length;
      const d2ActiveCount = allOrders.filter(
        (o) => o.driverId === "driver2" && o.status !== "completed"
      ).length;

      const drivers = [
        {
          ...HETEROGENEOUS_FLEET.driver1,
          telemetry: d1Telemetry || {
            lat: 13.0382,
            lng: 80.2466,
            speed: 28.0,
            status: "en_route",
          },
          activeStops: d1ActiveCount,
        },
        {
          ...HETEROGENEOUS_FLEET.driver2,
          telemetry: d2Telemetry || {
            lat: 13.0067,
            lng: 80.2575,
            speed: 35.0,
            status: "en_route",
          },
          activeStops: d2ActiveCount,
        },
      ];

      return res.json({ drivers });
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch fleet drivers" });
    }
  });

  // ==========================================
  // TELEMETRY & NETWORK AUDIT ROUTES (CN Focus)
  // ==========================================
  app.get("/api/telemetry", async (_req, res) => {
    try {
      const telemetry = await storage.getAllTelemetry();
      return res.json({ telemetry });
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch telemetry" });
    }
  });

  app.get("/api/network/stats", async (_req, res) => {
    try {
      const stats = await storage.getNetworkStats();
      return res.json(stats);
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch network stats" });
    }
  });

  app.get("/api/network/logs", async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 50;
      const logs = await storage.getNetworkLogs(limit);
      return res.json({ logs });
    } catch (error) {
      return res.status(500).json({ message: "Failed to fetch network logs" });
    }
  });

  // Application Layer Protocol Serialization Benchmark (JSON vs Packed Binary)
  app.get("/api/network/serialization-benchmark", async (_req, res) => {
    const samplePayload = {
      type: "LOCATION_PING",
      driverId: "driver1",
      lat: 13.0382,
      lng: 80.2466,
      speed: 26.5,
      heading: 85.0,
      timestamp: new Date().toISOString(),
    };

    const jsonString = JSON.stringify(samplePayload);
    const jsonBytes = Buffer.byteLength(jsonString, "utf8");

    // Compact Binary Packing (IEEE 754 Float32 + Int16 + Timestamp)
    // 1B opcode + 4B lat + 4B lng + 2B speed + 2B heading + 4B epoch sec = 17 Bytes
    const binaryBuffer = Buffer.alloc(17);
    binaryBuffer.writeUInt8(0x01, 0); // Opcode 0x01 = LOCATION_PING
    binaryBuffer.writeFloatLE(samplePayload.lat, 1);
    binaryBuffer.writeFloatLE(samplePayload.lng, 5);
    binaryBuffer.writeUInt16LE(Math.round(samplePayload.speed * 10), 9);
    binaryBuffer.writeUInt16LE(Math.round(samplePayload.heading * 10), 11);
    binaryBuffer.writeUInt32LE(Math.floor(Date.now() / 1000), 13);
    const binaryBytes = binaryBuffer.length;

    const savedPercent = ((1 - binaryBytes / jsonBytes) * 100).toFixed(1);
    const fleetHourlyMbJson = ((jsonBytes * 1800 * 100) / (1024 * 1024)).toFixed(1);
    const fleetHourlyMbBinary = ((binaryBytes * 1800 * 100) / (1024 * 1024)).toFixed(1);

    return res.json({
      protocol: "RFC-6455-FLEETSYNC",
      event: "LOCATION_PING",
      jsonSerialization: {
        format: "UTF-8 Text JSON",
        byteSize: jsonBytes,
        sample: samplePayload,
      },
      binarySerialization: {
        format: "Packed Binary Buffer (IEEE 754 Float32)",
        byteSize: binaryBytes,
        hexPreview: "0x" + binaryBuffer.toString("hex"),
      },
      metrics: {
        reductionPercent: `${savedPercent}%`,
        bandwidthSavedPerFrameBytes: jsonBytes - binaryBytes,
        fleetProjection100Drivers1Hour: {
          jsonBandwidthMb: `${fleetHourlyMbJson} MB`,
          binaryBandwidthMb: `${fleetHourlyMbBinary} MB`,
          savedBandwidthMb: `${(parseFloat(fleetHourlyMbJson) - parseFloat(fleetHourlyMbBinary)).toFixed(1)} MB`,
        },
      },
      conclusion: "Binary protocol buffers eliminate JSON key repetitions and syntax overhead, cutting cellular bandwidth by >80%.",
    });
  });

  // ==========================================
  // DEMO RESET ENDPOINT
  // ==========================================
  app.post("/api/demo/reset", async (_req, res) => {
    try {
      // Re-seed orders and telemetry to baseline
      const orders = await resetDatabase();
      // Broadcast reset event so both Dispatcher and Driver immediately refresh
      wsManager.broadcastToAll({
        type: "ROUTE_RESEQUENCED",
        data: { orders },
        timestamp: new Date().toISOString(),
      });
      return res.json({ message: "Demo data reset successfully", orders });
    } catch (error) {
      return res.status(500).json({ message: "Failed to reset demo data" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}

