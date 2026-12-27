/**
 * Automated Verification Suite for SPID-TW+ Heterogeneous Fleet Optimizer
 * 
 * Tests:
 * 1. Time-Dependent Traffic Congestion Model: g(t) = 1 + A * exp(-((t - tp)/w)^2)
 * 2. Variance Walk & Propagation Invariant: V_k = V_{k-1} + (cv * mu)^2
 * 3. Degenerate Invariant: When cv = 0, Variant B behaves identically to Variant A
 * 4. Chance-Constrained Feasibility Bound: t_k + z * sqrt(V_k) <= l_k
 * 5. Dynamic Cross-Vehicle Ejection (Variant E): Offloading uncollected order between Van & Bike
 * 6. Live Fleet Optimization & 4-Way Comparative Benchmark
 */

import {
  trafficCongestionMultiplier,
  expectedTravelTimeMin,
  walkRoute,
  makeDriverContext,
  evaluateCandidateInsertion,
  tryCrossVehicleEjection,
  optimizeHeterogeneousFleet,
  HETEROGENEOUS_FLEET,
  SpidStop,
  Z95,
} from "../server/spid-optimizer";
import { Order } from "../shared/schema";

async function runSpidVerificationSuite() {
  console.log("==================================================================");
  console.log("🧪 Running SPID-TW+ (Chance-Constrained / Ejection) Verification...");
  console.log("==================================================================");

  let passedTests = 0;
  let totalTests = 0;

  function assert(condition: boolean, testName: string, details?: string) {
    totalTests++;
    if (condition) {
      console.log(`✅ [TEST ${totalTests}] PASS: ${testName}`);
      passedTests++;
    } else {
      console.error(`❌ [TEST ${totalTests}] FAIL: ${testName}`);
      if (details) console.error(`   Details: ${details}`);
    }
  }

  // -------------------------------------------------------------
  // TEST 1: Time-Dependent Traffic Congestion Multiplier
  // -------------------------------------------------------------
  const vanProfile = HETEROGENEOUS_FLEET.driver1;
  const bikeProfile = HETEROGENEOUS_FLEET.driver2;

  // At free-flow time (t = 0), g(t) should be ~1.0
  const g0Van = trafficCongestionMultiplier(0.0, vanProfile);
  assert(
    Math.abs(g0Van - 1.0) < 0.05,
    "Congestion multiplier at t=0 min is near free-flow (1.0)",
    `Expected ~1.0, got ${g0Van.toFixed(3)}`
  );

  // At peak rush hour (t = 120), g(t) should be exactly 1 + A
  const gPeakVan = trafficCongestionMultiplier(120.0, vanProfile);
  assert(
    Math.abs(gPeakVan - 1.8) < 1e-6,
    "Van peak rush hour multiplier equals 1.8x (A = 0.8)",
    `Expected 1.8, got ${gPeakVan.toFixed(3)}`
  );

  const gPeakBike = trafficCongestionMultiplier(120.0, bikeProfile);
  assert(
    Math.abs(gPeakBike - 1.4) < 1e-6,
    "Bike peak rush hour multiplier equals 1.4x (A = 0.4 - Agile Lane Splitting)",
    `Expected 1.4, got ${gPeakBike.toFixed(3)}`
  );

  // -------------------------------------------------------------
  // TEST 2: Variance Walk & Accumulation Invariant
  // -------------------------------------------------------------
  const testStops: SpidStop[] = [
    {
      uid: "S1",
      customerName: "Stop 1",
      address: "Anna Nagar",
      lat: 13.085,
      lng: 80.2101,
      kind: "D",
      demand: 1,
      readyTimeMin: 0,
      deadlineMin: 60,
      serviceMin: 3.0,
      isPreloaded: true,
      isUrgent: false,
    },
    {
      uid: "S2",
      customerName: "Stop 2",
      address: "Velachery",
      lat: 12.9815,
      lng: 80.218,
      kind: "D",
      demand: 1,
      readyTimeMin: 0,
      deadlineMin: 120,
      serviceMin: 3.0,
      isPreloaded: true,
      isUrgent: false,
    },
  ];

  const origin = {
    lat: 13.0382,
    lng: 80.2466,
    departTimeMin: 0,
    accumulatedVariance: 0,
    currentLoad: 2,
    cumulativeDistKm: 0,
    serviceStartMin: 0,
  };

  const walk = walkRoute(origin, testStops, vanProfile);
  assert(walk.length === 2, "Walk returns exact state vectors for all stops");
  assert(
    walk[1].accumulatedVariance > walk[0].accumulatedVariance && walk[0].accumulatedVariance > 0,
    "Accumulated variance strictly increases along consecutive legs: V_2 > V_1 > 0",
    `V_0=0, V_1=${walk[0].accumulatedVariance.toFixed(2)}, V_2=${walk[1].accumulatedVariance.toFixed(2)}`
  );

  // -------------------------------------------------------------
  // TEST 3: Degenerate Invariant (Zero Variance matches Deterministic)
  // -------------------------------------------------------------
  const zeroVarProfile = { ...vanProfile, cvPlan: 0.0 };
  const walkZero = walkRoute(origin, testStops, zeroVarProfile);
  assert(
    Math.abs(walkZero[1].accumulatedVariance) < 1e-9,
    "Degenerate case: when cv_plan = 0, variance accumulation is strictly 0",
    `Variance: ${walkZero[1].accumulatedVariance}`
  );

  // -------------------------------------------------------------
  // TEST 4: Chance-Constrained Feasibility Bound
  // -------------------------------------------------------------
  const ctx = makeDriverContext("driver1", { lat: 13.0382, lng: 80.2466 }, testStops, Z95);
  assert(ctx.prefixMinSlack.length === 3, "DriverContext precomputes prefix-min slack array");

  // Candidate with impossible deadline should be rejected by chance constraint
  const tightUrgentStop: SpidStop = {
    uid: "URG-IMPOSSIBLE",
    customerName: "Impossible Urgent Stop",
    address: "Ennore",
    lat: 13.2000,
    lng: 80.3200,
    kind: "D",
    demand: 1,
    readyTimeMin: 0,
    deadlineMin: 2.0, // 2 minutes to Ennore is physically impossible
    serviceMin: 2.0,
    isPreloaded: false,
    isUrgent: true,
  };

  const rejectedCand = evaluateCandidateInsertion(ctx, [tightUrgentStop], 0, Z95);
  assert(
    rejectedCand === null,
    "Chance-constrained evaluator strictly rejects SLA-breaching candidate (returns null)",
    "Correctly deemed infeasible"
  );

  // -------------------------------------------------------------
  // TEST 5: Cross-Vehicle Ejection Invariant (Variant E)
  // -------------------------------------------------------------
  const bikeStops: SpidStop[] = [
    {
      uid: "S3",
      customerName: "Besant Nagar",
      address: "Besant Nagar 3rd Cross",
      lat: 13.0002,
      lng: 80.2668,
      kind: "D",
      demand: 1,
      readyTimeMin: 0,
      deadlineMin: 90,
      serviceMin: 1.5,
      isPreloaded: true,
      isUrgent: false,
    },
  ];

  const d1Ctx = makeDriverContext("driver1", { lat: 13.0382, lng: 80.2466 }, testStops, Z95);
  const d2Ctx = makeDriverContext("driver2", { lat: 13.0067, lng: 80.2575 }, bikeStops, Z95);

  const urgentStop: SpidStop = {
    uid: "ORD-URG-APOLLO",
    customerName: "Apollo Pharmacy",
    address: "Panagal Park, T. Nagar",
    lat: 13.0418,
    lng: 80.2341,
    kind: "D",
    demand: 1,
    readyTimeMin: 0,
    deadlineMin: 35.0,
    serviceMin: 2.0,
    isPreloaded: false,
    isUrgent: true,
  };

  const ejection = tryCrossVehicleEjection(urgentStop, { driver1: d1Ctx, driver2: d2Ctx }, Z95);
  assert(
    ejection !== null,
    "Cross-vehicle ejection finds valid swap candidate across Driver 1 and Driver 2",
    ejection ? `Ejected stop: ${ejection.ejectedStop.customerName}` : "No ejection found"
  );

  if (ejection) {
    assert(
      ejection.primaryCand.driverId !== ejection.recipientCand.driverId,
      "Ejection recipient is strictly different from primary driver",
      `Primary: ${ejection.primaryCand.driverId}, Recipient: ${ejection.recipientCand.driverId}`
    );
  }

  // -------------------------------------------------------------
  // TEST 6: Full Heterogeneous Fleet Optimization & 4-Way Benchmark
  // -------------------------------------------------------------
  const seededOrders: Order[] = [
    {
      id: "ORD-3001",
      customerName: "Priya Lakshmi",
      address: "Cenotaph Rd, Teynampet",
      lat: 13.0382,
      lng: 80.2466,
      status: "en_route",
      isUrgent: false,
      packageId: "PKG-55101",
      weight: "2.4 kg",
      timeWindow: "10:00 AM - 11:00 AM",
      deadline: "11:00 AM TODAY",
      sequenceOrder: 1,
      driverId: "driver1",
      phone: "+91 98410 12345",
      createdAt: new Date().toISOString(),
      completedAt: null,
    },
    {
      id: "ORD-3002",
      customerName: "Karthik Sundaram",
      address: "Anna Nagar 2nd Ave",
      lat: 13.085,
      lng: 80.2101,
      status: "upcoming",
      isUrgent: false,
      packageId: "PKG-55102",
      weight: "5.1 kg",
      timeWindow: "11:00 AM - 12:00 PM",
      deadline: "12:00 PM TODAY",
      sequenceOrder: 2,
      driverId: "driver1",
      phone: "+91 94440 67890",
      createdAt: new Date().toISOString(),
      completedAt: null,
    },
    {
      id: "ORD-3004",
      customerName: "Senthil Murugan",
      address: "Velachery Main Rd",
      lat: 12.9815,
      lng: 80.218,
      status: "upcoming",
      isUrgent: false,
      packageId: "PKG-55104",
      weight: "3.2 kg",
      timeWindow: "1:00 PM - 2:00 PM",
      deadline: "2:00 PM TODAY",
      sequenceOrder: 3,
      driverId: "driver1",
      phone: "+91 98401 55667",
      createdAt: new Date().toISOString(),
      completedAt: null,
    },
    {
      id: "ORD-3003",
      customerName: "Meena Venkatesh",
      address: "Besant Nagar 3rd Cross",
      lat: 13.0002,
      lng: 80.2668,
      status: "en_route",
      isUrgent: false,
      packageId: "PKG-55103",
      weight: "1.8 kg",
      timeWindow: "10:30 AM - 11:30 AM",
      deadline: "11:30 AM TODAY",
      sequenceOrder: 1,
      driverId: "driver2",
      phone: "+91 98765 11223",
      createdAt: new Date().toISOString(),
      completedAt: null,
    },
    {
      id: "ORD-3005",
      customerName: "Ananya Ramesh",
      address: "OMR IT Highway, Thoraipakkam",
      lat: 12.9348,
      lng: 80.2312,
      status: "upcoming",
      isUrgent: false,
      packageId: "PKG-55105",
      weight: "4.0 kg",
      timeWindow: "12:00 PM - 1:00 PM",
      deadline: "1:00 PM TODAY",
      sequenceOrder: 2,
      driverId: "driver2",
      phone: "+91 98840 99001",
      createdAt: new Date().toISOString(),
      completedAt: null,
    },
  ];

  const urgentOrder: Order = {
    id: "ORD-URG-APOLLO",
    customerName: "Apollo Hospital Pharmacy",
    address: "Panagal Park, T. Nagar",
    lat: 13.0418,
    lng: 80.2341,
    status: "upcoming",
    isUrgent: true,
    packageId: "PKG-URG-881",
    weight: "1.5 kg",
    timeWindow: "Express 30 mins",
    deadline: "11:00 AM TODAY",
    sequenceOrder: 0,
    driverId: "",
    phone: "+91 94440 11222",
    createdAt: new Date().toISOString(),
    completedAt: null,
  };

  const response = await optimizeHeterogeneousFleet(
    { lat: 13.0382, lng: 80.2466 },
    { lat: 13.0067, lng: 80.2575 },
    seededOrders,
    urgentOrder
  );

  assert(
    response.optimalStrategy !== undefined,
    "Fleet optimization returns optimal strategy result"
  );
  assert(
    response.comparison.variantA !== undefined &&
      response.comparison.variantAm5 !== undefined &&
      response.comparison.variantB !== undefined &&
      response.comparison.variantE !== undefined,
    "Comparative benchmark returns all 4 variants (A, Am5, B, E)"
  );
  assert(
    response.comparison.variantE.slaBreachRiskPercent <= response.comparison.variantA.slaBreachRiskPercent &&
      response.comparison.variantE.slaBreachRiskPercent >= 0 &&
      response.comparison.variantE.slaBreachRiskPercent <= 100,
    "SPID-TW+ Variant E analytically bounds SLA breach risk <= Variant A",
    `Variant E: ${response.comparison.variantE.slaBreachRiskPercent}%, Variant A: ${response.comparison.variantA.slaBreachRiskPercent}%`
  );
  assert(
    response.optimalStrategy.driver1Stops.length > 0 && response.optimalStrategy.driver2Stops.length > 0,
    "Both Driver 1 and Driver 2 have active delivery routes assigned",
    `D1 stops: ${response.optimalStrategy.driver1Stops.length}, D2 stops: ${response.optimalStrategy.driver2Stops.length}`
  );
  assert(
    response.optimalStrategy.driver1Polyline.length > 0 && response.optimalStrategy.driver2Polyline.length > 0,
    "Both Driver 1 (Blue) and Driver 2 (Green) polylines are populated with road coordinates",
    `D1 polyline points: ${response.optimalStrategy.driver1Polyline.length}, D2 polyline points: ${response.optimalStrategy.driver2Polyline.length}`
  );

  console.log("==================================================================");
  console.log(`🏁 SPID-TW+ VERIFICATION COMPLETE: ${passedTests}/${totalTests} TESTS PASSED`);
  console.log("==================================================================");

  if (passedTests !== totalTests) {
    process.exit(1);
  }
}

runSpidVerificationSuite().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
