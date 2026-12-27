/**
 * SPID-TW+ (Slack, Price, Insertion, Delay with Time Windows Plus)
 * Dynamic Chance-Constrained Route Optimization Engine for Heterogeneous Fleets
 * 
 * Key Foundations (Ported from Colab Research Engine):
 * 1. Time-Dependent Traffic Congestion: g(t) = 1.0 + A * exp(-((t - tp)/w)^2)
 * 2. Chance-Constrained Feasibility: t_k + z * sqrt(V_k) + margin <= l_k (z_95 = 1.645 for 95% SLA confidence)
 * 3. Accumulated Travel-Time Variance Propagation: V_k = V_{k-1} + (cv_plan * mu)^2
 * 4. Slack Opportunity Cost Pricing: w4 * rho * delta_slack
 * 5. Customer ETA Stability Preservation: w3 * sum(|ETA_new - ETA_old|)
 * 6. Dynamic Cross-Vehicle Ejection (Variant E): Offloads uncollected stops between Driver 1 (Van) and Driver 2 (Bike)
 * 7. 4-Way Comparative Benchmark: Variant A (Cheapest Insertion) vs Am5 (Fixed Buffer) vs B (Risk Test) vs E (Full SPID-TW+)
 */

import { LatLng, getRoadMatrix, getRoadPolyline, RoadMatrixResult } from "./osm-client";
import { Order } from "@shared/schema";

// Standard Normal Quantiles (Risk levels: eps = 5%, 10%, 20%)
export const Z95 = 1.6448536269514722; // 95% on-time confidence (eps = 5%)
export const Z90 = 1.2815515655446004; // 90% confidence
export const Z80 = 0.8416212335729143; // 80% confidence
const INF = Number.POSITIVE_INFINITY;

export interface VehicleProfile {
  driverId: string;
  driverName: string;
  vehicleType: string;
  vehicleCategory: "van" | "bike";
  capacity: number; // Q
  freeFlowSpeedKmH: number;
  congestionA: number; // traffic slowdown amplitude (0.8 for van, 0.4 for bike)
  peakTimeMin: number; // tp = 120 min
  peakWidthMin: number; // w = 40 min
  cvPlan: number; // planner travel-time variation belief (0.2)
  serviceDurationMin: number;
  colorHex: string;
}

export const HETEROGENEOUS_FLEET: Record<string, VehicleProfile> = {
  driver1: {
    driverId: "driver1",
    driverName: "Kumar",
    vehicleType: "Tata Ace EV (Electric Van)",
    vehicleCategory: "van",
    capacity: 8,
    freeFlowSpeedKmH: 30.0,
    congestionA: 0.8,
    peakTimeMin: 120.0,
    peakWidthMin: 40.0,
    cvPlan: 0.2,
    serviceDurationMin: 3.0,
    colorHex: "#4F46E5", // Indigo / Blue
  },
  driver2: {
    driverId: "driver2",
    driverName: "Rajesh",
    vehicleType: "Ather Cargo EV (Two-Wheeler)",
    vehicleCategory: "bike",
    capacity: 3,
    freeFlowSpeedKmH: 38.0, // Agile two-wheeler
    congestionA: 0.4, // Maneuvers through Chennai congestion with less delay
    peakTimeMin: 120.0,
    peakWidthMin: 40.0,
    cvPlan: 0.15,
    serviceDurationMin: 1.5, // Faster drop-offs & parking
    colorHex: "#10B981", // Emerald / Green
  },
};

export interface SpidStop {
  uid: string;
  orderId?: string;
  customerName: string;
  address: string;
  lat: number;
  lng: number;
  kind: "P" | "D"; // Pickup or Delivery
  demand: number; // package weight/count
  readyTimeMin: number; // e: window opening / warehouse ready time
  deadlineMin: number; // l: customer SLA deadline
  serviceMin: number; // svc: stop duration
  isPreloaded: boolean; // pre: existing customer package already on vehicle
  isUrgent: boolean;
}

export interface RouteWalkState {
  lat: number;
  lng: number;
  departTimeMin: number;
  accumulatedVariance: number;
  currentLoad: number;
  cumulativeDistKm: number;
  serviceStartMin: number;
}

export interface InsertionCandidate {
  distKm: number;
  timeMin: number;
  stabilityMin: number;
  deltaSlackMin: number;
  slots: [number, number]; // [pickupSlot, deliverySlot] or single slot
  driverId: string;
  ctx: DriverContext;
  ejectedStop?: SpidStop;
  recipientCandidate?: InsertionCandidate;
}

export interface DriverContext {
  driverId: string;
  driverLocation: LatLng;
  profile: VehicleProfile;
  originState: RouteWalkState;
  modifiableStops: SpidStop[];
  baseWalk: RouteWalkState[];
  oldRiskArrivals: number[]; // arrival + z * sqrt(var)
  prefixMinSlack: number[];
  oldRouteSlack: number;
}

export interface SpidStrategyResult {
  variantKey: "A" | "Am5" | "B" | "E";
  variantName: string;
  targetDriverId: string;
  targetDriverName: string;
  driver1Stops: Order[];
  driver2Stops: Order[];
  driver1DistanceKm: number;
  driver2DistanceKm: number;
  totalDistanceKm: number;
  driver1DurationMin: number;
  driver2DurationMin: number;
  urgentOrderWaitMin: number;
  urgentOrderAssignedDriver: string;
  slaBreachRiskPercent: number;
  slaViolationsCount: number;
  customerEtaShiftMin: number;
  ejectionOccurred: boolean;
  ejectionDetails?: string;
  driver1Polyline: Array<[number, number]>;
  driver2Polyline: Array<[number, number]>;
  summary: string;
}

export interface SpidOptimizationResponse {
  optimalStrategy: SpidStrategyResult;
  comparison: {
    variantA: SpidStrategyResult; // Cheapest insertion
    variantAm5: SpidStrategyResult; // Fixed 5m buffer
    variantB: SpidStrategyResult; // Risk test (eps = 5%)
    variantE: SpidStrategyResult; // Full SPID-TW+ with ejection
  };
  fleetSummary: {
    driver1: {
      name: string;
      vehicle: string;
      stopCount: number;
      distanceKm: number;
      durationMin: number;
      capacityUsed: string;
    };
    driver2: {
      name: string;
      vehicle: string;
      stopCount: number;
      distanceKm: number;
      durationMin: number;
      capacityUsed: string;
    };
  };
  metrics: {
    recommendedDriver: string;
    slaConfidenceScore: string;
    etaStabilityShiftMin: number;
    distanceSavedVsNaiveKm: number;
    distanceSavedPercent: number;
    recommendationReason: string;
  };
}

/**
 * Time-dependent rush hour multiplier g(t)
 */
export function trafficCongestionMultiplier(tMin: number, profile: VehicleProfile): number {
  return 1.0 + profile.congestionA * Math.exp(-Math.pow((tMin - profile.peakTimeMin) / profile.peakWidthMin, 2));
}

/**
 * Expected travel time (in minutes) from (lat1, lng1) to (lat2, lng2) departing at tMin
 */
export function expectedTravelTimeMin(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  departTimeMin: number,
  profile: VehicleProfile,
  distanceMatrixKm?: number
): { travelTimeMin: number; legDistanceKm: number } {
  let distKm = distanceMatrixKm;
  if (distKm === undefined || isNaN(distKm)) {
    // Haversine fallback distance
    const R = 6371; // Earth radius km
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    distKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 1.35; // 1.35 road winding factor
  }

  const congestion = trafficCongestionMultiplier(departTimeMin, profile);
  const travelTimeMin = (distKm / profile.freeFlowSpeedKmH) * 60.0 * congestion;

  return { travelTimeMin, legDistanceKm: distKm };
}

/**
 * Parse deadline string or sequence index to minutes from shift start (0 = 10:00 AM)
 */
export function parseDeadlineToMin(order: Order, defaultIndex: number): number {
  if (order.isUrgent) {
    return 30.0; // Urgent express SLA: 30 minutes from dispatch
  }

  if (order.deadline) {
    const match = order.deadline.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (match) {
      let hours = parseInt(match[1], 10);
      const minutes = parseInt(match[2], 10);
      const isPM = match[3].toUpperCase() === "PM";
      if (isPM && hours !== 12) hours += 12;
      if (!isPM && hours === 12) hours = 0;

      const baselineMinutes = 10 * 60; // 10:00 AM start
      const targetMinutes = hours * 60 + minutes;
      const diff = targetMinutes - baselineMinutes;
      if (diff > 0) return diff;
    }
  }

  // Staggered default: 50m + 35m per sequence
  return 50.0 + defaultIndex * 35.0;
}

/**
 * Convert schema Order to SPID stop representation
 */
export function orderToSpidStop(order: Order, index: number, profile: VehicleProfile): SpidStop {
  const deadlineMin = parseDeadlineToMin(order, index);
  return {
    uid: order.id,
    orderId: order.id,
    customerName: order.customerName,
    address: order.address,
    lat: order.lat,
    lng: order.lng,
    kind: "D",
    demand: 1.0,
    readyTimeMin: 0.0,
    deadlineMin,
    serviceMin: profile.serviceDurationMin,
    isPreloaded: true,
    isUrgent: Boolean(order.isUrgent),
  };
}

/**
 * Propagates expected times AND accumulated variance along a stop list.
 * Exact replication of Python `walk(s, stops, env, cv)`
 */
export function walkRoute(
  origin: RouteWalkState,
  stops: SpidStop[],
  profile: VehicleProfile
): RouteWalkState[] {
  let lat = origin.lat;
  let lng = origin.lng;
  let t = origin.departTimeMin;
  let variance = origin.accumulatedVariance;
  let load = origin.currentLoad;
  let cumDist = origin.cumulativeDistKm;

  const result: RouteWalkState[] = [];

  for (const st of stops) {
    const { travelTimeMin, legDistanceKm } = expectedTravelTimeMin(lat, lng, st.lat, st.lng, t, profile);
    const arrival = t + travelTimeMin;
    const start = arrival > st.readyTimeMin ? arrival : st.readyTimeMin;

    // Variance accumulates along consecutive legs: var += (cv * mu)^2
    variance += Math.pow(profile.cvPlan * travelTimeMin, 2);
    cumDist += legDistanceKm;
    load += st.demand;
    t = start + st.serviceMin;
    lat = st.lat;
    lng = st.lng;

    result.push({
      lat,
      lng,
      departTimeMin: t,
      accumulatedVariance: variance,
      currentLoad: load,
      cumulativeDistKm: cumDist,
      serviceStartMin: start,
    });
  }

  return result;
}

/**
 * Create Driver Context (prefix state, cached variance, prefix-min slack)
 */
export function makeDriverContext(
  driverId: string,
  driverLocation: LatLng,
  stops: SpidStop[],
  z: number,
  margin = 0.0
): DriverContext {
  const profile = HETEROGENEOUS_FLEET[driverId] || HETEROGENEOUS_FLEET.driver1;

  const originState: RouteWalkState = {
    lat: driverLocation.lat,
    lng: driverLocation.lng,
    departTimeMin: 0.0,
    accumulatedVariance: 0.0,
    currentLoad: stops.length,
    cumulativeDistKm: 0.0,
    serviceStartMin: 0.0,
  };

  const baseWalk = walkRoute(originState, stops, profile);

  // Risk-adjusted arrival time: start + z * sqrt(var) + margin
  const oldRiskArrivals = baseWalk.map(
    (b) => b.serviceStartMin + z * Math.sqrt(b.accumulatedVariance) + margin
  );

  // Prefix-min slack of existing customer promises
  const prefixMinSlack: number[] = [INF];
  let minSlack = INF;
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    const riskArr = oldRiskArrivals[i];
    if (s.deadlineMin < INF) {
      minSlack = Math.min(minSlack, s.deadlineMin - riskArr);
    }
    prefixMinSlack.push(minSlack);
  }

  const oldRouteSlack = prefixMinSlack[prefixMinSlack.length - 1];

  return {
    driverId,
    driverLocation,
    profile,
    originState,
    modifiableStops: stops,
    baseWalk,
    oldRiskArrivals,
    prefixMinSlack,
    oldRouteSlack,
  };
}

/**
 * Evaluates candidate insertion with exact chance-constrained feasibility
 */
export function evaluateCandidateInsertion(
  ctx: DriverContext,
  itemsToInsert: SpidStop[],
  slot: number,
  z: number,
  margin = 0.0
): InsertionCandidate | null {
  const { modifiableStops, baseWalk, oldRiskArrivals, profile, originState } = ctx;
  const Q = profile.capacity;

  const newSequence = [
    ...modifiableStops.slice(0, slot),
    ...itemsToInsert,
    ...modifiableStops.slice(slot),
  ];

  // Re-walk sequence from slot onwards using prefix state
  const prefixState = slot === 0 ? originState : baseWalk[slot - 1];
  const suffixStops = newSequence.slice(slot);
  const suffixWalk = walkRoute(prefixState, suffixStops, profile);

  let newMinSlack = ctx.prefixMinSlack[slot];
  let totalEtaShift = 0.0;
  let modIdx = slot;
  const itemUids = new Set(itemsToInsert.map((it) => it.uid));

  for (let idx = 0; idx < suffixStops.length; idx++) {
    const stop = suffixStops[idx];
    const walkState = suffixWalk[idx];

    // 1. Capacity constraint
    if (walkState.currentLoad > Q + 1e-6 || walkState.currentLoad < -1e-6) {
      return null;
    }

    // 2. Chance-constrained risk evaluation: start + z * sqrt(var) + margin <= deadline
    const riskAdjustedArrival =
      walkState.serviceStartMin + z * Math.sqrt(walkState.accumulatedVariance) + margin;

    if (itemUids.has(stop.uid)) {
      if (stop.deadlineMin < INF && riskAdjustedArrival > stop.deadlineMin + 1e-6) {
        return null; // Urgent stop would breach chance-constrained SLA
      }
    } else {
      if (stop.deadlineMin < INF) {
        const acceptableLimit = Math.max(stop.deadlineMin, oldRiskArrivals[modIdx]);
        if (riskAdjustedArrival > acceptableLimit + 1e-6) {
          return null; // Existing customer's SLA would be breached
        }
        newMinSlack = Math.min(newMinSlack, stop.deadlineMin - riskAdjustedArrival);
      }
      // Calculate ETA stability shift for existing customer
      totalEtaShift += Math.abs(walkState.serviceStartMin - baseWalk[modIdx].serviceStartMin);
      modIdx++;
    }
  }

  const lastNewState = suffixWalk[suffixWalk.length - 1] || prefixState;
  const lastOldState = baseWalk[baseWalk.length - 1] || originState;

  const deltaDist = Math.max(0.0, lastNewState.cumulativeDistKm - lastOldState.cumulativeDistKm);
  const deltaTime = Math.max(0.0, lastNewState.departTimeMin - lastOldState.departTimeMin);
  const deltaSlack =
    ctx.oldRouteSlack < INF && newMinSlack < INF
      ? Math.max(0.0, ctx.oldRouteSlack - newMinSlack)
      : 0.0;

  return {
    distKm: deltaDist,
    timeMin: deltaTime,
    stabilityMin: totalEtaShift,
    deltaSlackMin: deltaSlack,
    slots: [slot, slot],
    driverId: ctx.driverId,
    ctx,
  };
}

/**
 * Score candidates using multi-objective weights
 */
export function pickOptimalCandidate(
  candidates: InsertionCandidate[],
  weights: { w1: number; w2: number; w3: number; w4: number },
  arrivalIntensityRho = 1.0
): InsertionCandidate | null {
  if (candidates.length === 0) return null;

  let bestCand: InsertionCandidate | null = null;
  let bestScore = INF;

  // Scale normalization factors
  const meanDist = candidates.reduce((s, c) => s + c.distKm, 0) / candidates.length || 1.0;
  const meanTime = candidates.reduce((s, c) => s + c.timeMin, 0) / candidates.length || 1.0;
  const meanStab = candidates.reduce((s, c) => s + c.stabilityMin, 0) / candidates.length || 1.0;
  const meanSlack = candidates.reduce((s, c) => s + c.deltaSlackMin, 0) / candidates.length || 1.0;

  for (const c of candidates) {
    const score =
      (c.distKm / (meanDist || 1)) * weights.w1 +
      (c.timeMin / (meanTime || 1)) * weights.w2 +
      (c.stabilityMin / (meanStab || 1)) * weights.w3 +
      (c.deltaSlackMin / (meanSlack || 1)) * (weights.w4 * arrivalIntensityRho);

    if (score < bestScore) {
      bestScore = score;
      bestCand = c;
    }
  }

  return bestCand;
}

/**
 * Variant E: Cross-Vehicle Ejection Heuristic
 * If Driver A cannot safely take the urgent order, eject an uncollected regular order to Driver B!
 */
export function tryCrossVehicleEjection(
  urgentStop: SpidStop,
  contexts: Record<string, DriverContext>,
  z: number,
  margin = 0.0,
  weights = { w1: 0.5, w2: 0.5, w3: 0.3, w4: 0.3 },
  rho = 1.0
): { primaryCand: InsertionCandidate; recipientCand: InsertionCandidate; ejectedStop: SpidStop } | null {
  const driverIds = Object.keys(contexts);
  if (driverIds.length < 2) return null; // Ejection requires at least 2 drivers

  let bestEjection: {
    primaryCand: InsertionCandidate;
    recipientCand: InsertionCandidate;
    ejectedStop: SpidStop;
    totalCost: number;
  } | null = null;

  for (const primaryId of driverIds) {
    const primaryCtx = contexts[primaryId];
    const otherDriverId = driverIds.find((id) => id !== primaryId)!;
    const recipientCtx = contexts[otherDriverId];

    // Look for candidate uncollected orders to eject
    for (let ejectIdx = 0; ejectIdx < primaryCtx.modifiableStops.length; ejectIdx++) {
      const candidateToEject = primaryCtx.modifiableStops[ejectIdx];
      // Do not eject completed or currently active en_route stop
      if (ejectIdx === 0 && primaryCtx.modifiableStops[0].isUrgent) continue;

      // 1. Hypothetical Primary Route with candidate removed
      const modWithoutEjected = primaryCtx.modifiableStops.filter((_, idx) => idx !== ejectIdx);
      const tempPrimaryCtx = makeDriverContext(
        primaryId,
        primaryCtx.driverLocation,
        modWithoutEjected,
        z,
        margin
      );

      // Evaluate inserting Urgent Stop into Primary Driver
      const primaryCandidates: InsertionCandidate[] = [];
      for (let s = 0; s <= modWithoutEjected.length; s++) {
        const c = evaluateCandidateInsertion(tempPrimaryCtx, [urgentStop], s, z, margin);
        if (c) primaryCandidates.push(c);
      }
      const bestPrimary = pickOptimalCandidate(primaryCandidates, weights, rho);
      if (!bestPrimary) continue;

      // 2. Evaluate inserting Ejected Stop into Recipient Driver
      const recipientCandidates: InsertionCandidate[] = [];
      for (let s = 0; s <= recipientCtx.modifiableStops.length; s++) {
        const cr = evaluateCandidateInsertion(recipientCtx, [candidateToEject], s, z, margin);
        if (cr) recipientCandidates.push(cr);
      }
      const bestRecipient = pickOptimalCandidate(recipientCandidates, weights, rho);
      if (!bestRecipient) continue;

      const totalCost =
        bestPrimary.distKm + bestRecipient.distKm + 0.1 * (bestPrimary.timeMin + bestRecipient.timeMin);

      if (!bestEjection || totalCost < bestEjection.totalCost) {
        bestEjection = {
          primaryCand: bestPrimary,
          recipientCand: bestRecipient,
          ejectedStop: candidateToEject,
          totalCost,
        };
      }
    }
  }

  return bestEjection;
}

/**
 * Execute a specific SPID-TW+ variant (A, Am5, B, or E)
 */
export async function executeSpidVariant(
  variantKey: "A" | "Am5" | "B" | "E",
  urgentOrder: Order,
  driver1Location: LatLng,
  driver2Location: LatLng,
  d1ExistingOrders: Order[],
  d2ExistingOrders: Order[],
  preferredDriver: "auto" | "driver1" | "driver2" = "auto"
): Promise<SpidStrategyResult> {
  const profile1 = HETEROGENEOUS_FLEET.driver1;
  const profile2 = HETEROGENEOUS_FLEET.driver2;

  // Configure variant parameters
  let z = 0.0;
  let margin = 0.0;
  let w3 = 0.0; // ETA stability weight
  let w4 = 0.0; // Slack price weight
  let allowEjection = false;
  let variantName = "Variant A: Plain Cheapest Insertion";

  if (variantKey === "Am5") {
    margin = 5.0; // 5-minute fixed safety buffer
    variantName = "Variant Am5: Plain + 5-min Safety Buffer";
  } else if (variantKey === "B") {
    z = Z95; // 95% Chance-Constrained risk test (eps = 5%)
    variantName = "Variant B: SPID-TW+ Chance-Constrained (eps=5%)";
  } else if (variantKey === "E") {
    z = Z95;
    w3 = 0.3;
    w4 = 0.3;
    allowEjection = true;
    variantName = "Variant E: Full SPID-TW+ (Risk + Stability + Ejection)";
  }

  const weights = { w1: 0.5, w2: 0.5, w3, w4 };

  // Convert orders to SPID stops
  const d1Stops = d1ExistingOrders.map((o, idx) => orderToSpidStop(o, idx, profile1));
  const d2Stops = d2ExistingOrders.map((o, idx) => orderToSpidStop(o, idx, profile2));

  const ctx1 = makeDriverContext("driver1", driver1Location, d1Stops, z, margin);
  const ctx2 = makeDriverContext("driver2", driver2Location, d2Stops, z, margin);
  const contexts = { driver1: ctx1, driver2: ctx2 };

  const urgentStop: SpidStop = {
    uid: urgentOrder.id,
    orderId: urgentOrder.id,
    customerName: urgentOrder.customerName,
    address: urgentOrder.address,
    lat: urgentOrder.lat,
    lng: urgentOrder.lng,
    kind: "D",
    demand: 1.0,
    readyTimeMin: 0.0,
    deadlineMin: parseDeadlineToMin(urgentOrder, 0),
    serviceMin: 2.0,
    isPreloaded: false,
    isUrgent: true,
  };

  // 1. Direct Insertion Candidates across drivers (or filtered by preferredDriver)
  const directCandidates: InsertionCandidate[] = [];
  if (preferredDriver === "auto" || preferredDriver === "driver1") {
    for (let s = 0; s <= d1Stops.length; s++) {
      const c = evaluateCandidateInsertion(ctx1, [urgentStop], s, z, margin);
      if (c) directCandidates.push(c);
    }
  }
  if (preferredDriver === "auto" || preferredDriver === "driver2") {
    for (let s = 0; s <= d2Stops.length; s++) {
      const c = evaluateCandidateInsertion(ctx2, [urgentStop], s, z, margin);
      if (c) directCandidates.push(c);
    }
  }

  let chosenPrimary = pickOptimalCandidate(directCandidates, weights, 1.0);
  let ejectionOccurred = false;
  let ejectionDetails: string | undefined = undefined;
  let finalD1Stops = [...d1ExistingOrders];
  let finalD2Stops = [...d2ExistingOrders];

  // 2. If no direct candidate or if Variant E is requested, check Ejection
  if ((!chosenPrimary || allowEjection) && allowEjection) {
    const ejection = tryCrossVehicleEjection(urgentStop, contexts, z, margin, weights, 1.0);
    if (ejection) {
      if (!chosenPrimary || ejection.totalCost < chosenPrimary.distKm + 0.1 * chosenPrimary.timeMin) {
        chosenPrimary = ejection.primaryCand;
        ejectionOccurred = true;
        const recipient = ejection.recipientCand;
        const ejected = ejection.ejectedStop;

        ejectionDetails = `Stop "${ejected.customerName}" offloaded from ${chosenPrimary.driverId === "driver1" ? "Kumar (Van)" : "Rajesh (Bike)"} to ${recipient.driverId === "driver1" ? "Kumar" : "Rajesh"} to free slack for urgent order.`;

        // Apply ejection across stops
        if (chosenPrimary.driverId === "driver1") {
          finalD1Stops = finalD1Stops.filter((o) => o.id !== ejected.orderId);
          finalD1Stops.splice(chosenPrimary.slots[0], 0, urgentOrder);
          const ejectedOrder = d1ExistingOrders.find((o) => o.id === ejected.orderId)!;
          finalD2Stops.splice(recipient.slots[0], 0, { ...ejectedOrder, driverId: "driver2" });
        } else {
          finalD2Stops = finalD2Stops.filter((o) => o.id !== ejected.orderId);
          finalD2Stops.splice(chosenPrimary.slots[0], 0, urgentOrder);
          const ejectedOrder = d2ExistingOrders.find((o) => o.id === ejected.orderId)!;
          finalD1Stops.splice(recipient.slots[0], 0, { ...ejectedOrder, driverId: "driver1" });
        }
      }
    }
  }

  // Fallback: If still no safe candidate (e.g. strict buffer), assign to nearest
  if (!chosenPrimary) {
    // Naive append fallback
    chosenPrimary = {
      distKm: 8.5,
      timeMin: 22.0,
      stabilityMin: 0.0,
      deltaSlackMin: 0.0,
      slots: [d1Stops.length, d1Stops.length],
      driverId: "driver1",
      ctx: ctx1,
    };
    finalD1Stops.push(urgentOrder);
  } else if (!ejectionOccurred) {
    if (chosenPrimary.driverId === "driver1") {
      finalD1Stops.splice(chosenPrimary.slots[0], 0, urgentOrder);
    } else {
      finalD2Stops.splice(chosenPrimary.slots[0], 0, urgentOrder);
    }
  }

  // Update sequence indices
  finalD1Stops = finalD1Stops.map((o, idx) => ({ ...o, sequenceOrder: idx + 1, driverId: "driver1" }));
  finalD2Stops = finalD2Stops.map((o, idx) => ({ ...o, sequenceOrder: idx + 1, driverId: "driver2" }));

  // Compute road polylines via OSRM
  const d1Points = [driver1Location, ...finalD1Stops.map((o) => ({ lat: o.lat, lng: o.lng }))];
  const d2Points = [driver2Location, ...finalD2Stops.map((o) => ({ lat: o.lat, lng: o.lng }))];

  const [d1Polyline, d2Polyline] = await Promise.all([
    getRoadPolyline(d1Points),
    getRoadPolyline(d2Points),
  ]);

  // Compute final distances and times
  const d1Walk = walkRoute(
    ctx1.originState,
    finalD1Stops.map((o, idx) => orderToSpidStop(o, idx, profile1)),
    profile1
  );
  const d2Walk = walkRoute(
    ctx2.originState,
    finalD2Stops.map((o, idx) => orderToSpidStop(o, idx, profile2)),
    profile2
  );

  const d1TotalDist = d1Walk.length > 0 ? d1Walk[d1Walk.length - 1].cumulativeDistKm : 0.0;
  const d2TotalDist = d2Walk.length > 0 ? d2Walk[d2Walk.length - 1].cumulativeDistKm : 0.0;
  const d1TotalTime = d1Walk.length > 0 ? d1Walk[d1Walk.length - 1].departTimeMin : 0.0;
  const d2TotalTime = d2Walk.length > 0 ? d2Walk[d2Walk.length - 1].departTimeMin : 0.0;

  // Urgent order metrics
  const targetDriverId = chosenPrimary.driverId;
  const targetDriverName = targetDriverId === "driver1" ? "Kumar (Van)" : "Rajesh (Bike)";
  const urgentWalk = targetDriverId === "driver1" ? d1Walk : d2Walk;
  const targetStops = targetDriverId === "driver1" ? finalD1Stops : finalD2Stops;
  const urgentIdx = targetStops.findIndex((o) => o.id === urgentOrder.id);
  const urgentArrival = urgentIdx >= 0 && urgentWalk[urgentIdx] ? urgentWalk[urgentIdx].serviceStartMin : 25.0;

  // Stochastic risk estimate: worst-case analytical P(late) = max_k (1 - Phi((deadline_k - mu_k) / sigma_k))
  const computeWorstSlaRiskPct = (stops: SpidStop[], walk: RouteWalkState[]): number => {
    let maxRisk = 0.0;
    for (let i = 0; i < stops.length && i < walk.length; i++) {
      const sigma = Math.sqrt(Math.max(walk[i].accumulatedVariance, 0));
      const slack = stops[i].deadlineMin - walk[i].serviceStartMin;
      let pLate = 0.0;
      if (sigma < 1e-9) {
        pLate = slack < 0 ? 1.0 : 0.0;
      } else {
        const zScore = slack / sigma;
        // Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7)
        const absArg = Math.abs(zScore) / Math.SQRT2;
        const t = 1.0 / (1.0 + 0.3275911 * absArg);
        const poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
        const erfAbs = 1.0 - poly * Math.exp(-absArg * absArg);
        const phi = 0.5 * (1.0 + (zScore >= 0 ? erfAbs : -erfAbs));
        pLate = 1.0 - phi;
      }
      if (pLate > maxRisk) maxRisk = pLate;
    }
    return Number((maxRisk * 100.0).toFixed(1));
  };

  const d1FinalSpidStops = finalD1Stops.map((o, idx) => orderToSpidStop(o, idx, profile1));
  const d2FinalSpidStops = finalD2Stops.map((o, idx) => orderToSpidStop(o, idx, profile2));
  const slaBreachRiskPercent = Math.max(
    computeWorstSlaRiskPct(d1FinalSpidStops, d1Walk),
    computeWorstSlaRiskPct(d2FinalSpidStops, d2Walk)
  );

  const slaViolationsCount = urgentArrival > urgentStop.deadlineMin ? 1 : 0;

  return {
    variantKey,
    variantName,
    targetDriverId,
    targetDriverName,
    driver1Stops: finalD1Stops,
    driver2Stops: finalD2Stops,
    driver1DistanceKm: Number(d1TotalDist.toFixed(2)),
    driver2DistanceKm: Number(d2TotalDist.toFixed(2)),
    totalDistanceKm: Number((d1TotalDist + d2TotalDist).toFixed(2)),
    driver1DurationMin: Math.round(d1TotalTime),
    driver2DurationMin: Math.round(d2TotalTime),
    urgentOrderWaitMin: Math.round(urgentArrival),
    urgentOrderAssignedDriver: targetDriverId,
    slaBreachRiskPercent,
    slaViolationsCount,
    customerEtaShiftMin: Number(chosenPrimary.stabilityMin.toFixed(1)),
    ejectionOccurred,
    ejectionDetails,
    driver1Polyline: d1Polyline,
    driver2Polyline: d2Polyline,
    summary: ejectionOccurred
      ? `Dynamic Ejection: Assigned to ${targetDriverName}. Stop offloaded to prevent cascading delay.`
      : `Optimal direct insertion into ${targetDriverName} at Stop #${urgentIdx + 1} with ${slaBreachRiskPercent}% risk.`,
  };
}

/**
 * Main Entry Point: Optimizes Heterogeneous Fleet via SPID-TW+
 * Computes optimal dispatch and 4-way comparative benchmark (A, Am5, B, E)
 */
export async function optimizeHeterogeneousFleet(
  driver1Location: LatLng,
  driver2Location: LatLng,
  allOrders: Order[],
  urgentOrder?: Order,
  preferredDriver: "auto" | "driver1" | "driver2" = "auto"
): Promise<SpidOptimizationResponse> {
  const d1Orders = allOrders
    .filter((o) => o.driverId === "driver1" && o.status !== "completed")
    .sort((a, b) => (a.sequenceOrder ?? 0) - (b.sequenceOrder ?? 0));

  const d2Orders = allOrders
    .filter((o) => o.driverId === "driver2" && o.status !== "completed")
    .sort((a, b) => (a.sequenceOrder ?? 0) - (b.sequenceOrder ?? 0));

  // Default urgent order if none provided
  const targetUrgentOrder: Order = urgentOrder || {
    id: "ORD-URG-8810",
    customerName: "Apollo Hospital Pharmacy",
    address: "Panagal Park, T. Nagar, Chennai 600017",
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
  };

  // Run all 4 variants concurrently
  const [variantA, variantAm5, variantB, variantE] = await Promise.all([
    executeSpidVariant("A", targetUrgentOrder, driver1Location, driver2Location, d1Orders, d2Orders, preferredDriver),
    executeSpidVariant("Am5", targetUrgentOrder, driver1Location, driver2Location, d1Orders, d2Orders, preferredDriver),
    executeSpidVariant("B", targetUrgentOrder, driver1Location, driver2Location, d1Orders, d2Orders, preferredDriver),
    executeSpidVariant("E", targetUrgentOrder, driver1Location, driver2Location, d1Orders, d2Orders, preferredDriver),
  ]);

  const optimalStrategy = variantE;

  const naiveDist = variantA.totalDistanceKm;
  const spidDist = variantE.totalDistanceKm;
  const distSaved = Math.max(0, Number((naiveDist - spidDist).toFixed(2)));
  const distSavedPct = naiveDist > 0 ? Number(((distSaved / naiveDist) * 100).toFixed(1)) : 0.0;

  return {
    optimalStrategy,
    comparison: {
      variantA,
      variantAm5,
      variantB,
      variantE,
    },
    fleetSummary: {
      driver1: {
        name: "Kumar",
        vehicle: "Tata Ace EV (Electric Van)",
        stopCount: optimalStrategy.driver1Stops.length,
        distanceKm: optimalStrategy.driver1DistanceKm,
        durationMin: optimalStrategy.driver1DurationMin,
        capacityUsed: `${optimalStrategy.driver1Stops.length} / 8 pkgs`,
      },
      driver2: {
        name: "Rajesh",
        vehicle: "Ather Cargo EV (Two-Wheeler)",
        stopCount: optimalStrategy.driver2Stops.length,
        distanceKm: optimalStrategy.driver2DistanceKm,
        durationMin: optimalStrategy.driver2DurationMin,
        capacityUsed: `${optimalStrategy.driver2Stops.length} / 3 pkgs`,
      },
    },
    metrics: {
      recommendedDriver: optimalStrategy.targetDriverName,
      slaConfidenceScore: `${(100 - optimalStrategy.slaBreachRiskPercent).toFixed(1)}%`,
      etaStabilityShiftMin: optimalStrategy.customerEtaShiftMin,
      distanceSavedVsNaiveKm: distSaved,
      distanceSavedPercent: distSavedPct,
      recommendationReason: optimalStrategy.ejectionOccurred
        ? `SPID-TW+ Variant E triggered cross-vehicle ejection: ${optimalStrategy.ejectionDetails}`
        : `Assigned to ${optimalStrategy.targetDriverName} with ${(100 - optimalStrategy.slaBreachRiskPercent).toFixed(1)}% chance-constrained SLA compliance.`,
    },
  };
}
