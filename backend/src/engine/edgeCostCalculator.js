
/**
 * RapidResQ - Edge Cost Calculator
 *
 * Responsibilities:
 * 1. Determine whether a directed road edge is usable.
 * 2. Evaluate active road incidents.
 * 3. Select the best available speed estimate.
 * 4. Calculate edge traversal time in seconds.
 *
 * This module does not modify the original road graph.
 */

const DEFAULT_CONFIG = Object.freeze({
    maxTrafficAgeSeconds: 120,

    // Initial fallback estimates for Bengaluru urban routing.
    // These are engineering defaults, NOT measured traffic speeds.
    fallbackSpeedKph: Object.freeze({
        motorway: 60,
        motorway_link: 35,
        trunk: 45,
        trunk_link: 30,
        primary: 30,
        primary_link: 25,
        secondary: 25,
        secondary_link: 20,
        tertiary: 20,
        tertiary_link: 15,
        residential: 15,
        living_street: 10,
        unclassified: 15,
        service: 10,
        road: 15,
        track: 8
    })
});

const NON_VEHICLE_ROAD_CLASSES = new Set([
    "footway",
    "path",
    "cycleway",
    "pedestrian",
    "steps"
]);

function isValidPositiveNumber(value) {
    return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0
    );
}

function parseTimestamp(value) {
    const timestamp = Date.parse(value);

    return Number.isFinite(timestamp) ? timestamp : null;
}

function getActiveIncident(incident, now) {
    if (!incident || typeof incident !== "object") {
        return false;
    }

    if (typeof incident.isActive === "boolean") {
        return incident.isActive;
    }

    const start = parseTimestamp(incident.startsAt);

    if (start === null || now < start) {
        return false;
    }

    if (!incident.endsAt) {
        return true;
    }

    const end = parseTimestamp(incident.endsAt);

    if (end === null) {
        return false;
    }

    return now < end;
}

function isTrustedClosure(incident) {
    const confirmed =
        incident.verificationStatus === "confirmed";

    if (!confirmed) {
        return false;
    }

    if (
        incident.sourceType === "authority" ||
        incident.sourceType === "traffic_provider"
    ) {
        return true;
    }

    return (
        incident.sourceType === "crowdsourced" &&
        incident.verifiedBy === "dispatcher"
    );
}

function evaluateIncidents(edge, now) {
    const result = {
        blocked: false,
        reason: null,
        warnings: []
    };

    const incidents = Array.isArray(edge.incidents)
        ? edge.incidents
        : [];

    for (const incident of incidents) {
        if (!incident || typeof incident !== "object") {
            result.warnings.push("INVALID_INCIDENT_RECORD");
            continue;
        }

        if (!getActiveIncident(incident, now)) {
            continue;
        }

        const affectedDirection =
            incident.affectedDirection || "unknown";

        // This edge is directed. An incident affecting
        // the opposite direction must not block this edge.
        if (
            affectedDirection === "opposite_edge"
        ) {
            continue;
        }

        if (
            incident.effect === "full_closure" &&
            affectedDirection === "both" ||
            incident.effect === "full_closure" &&
            affectedDirection === "this_edge"
        ) {
            if (isTrustedClosure(incident)) {
                result.blocked = true;
                result.reason = "CONFIRMED_FULL_CLOSURE";
                return result;
            }

            result.warnings.push(
                "UNVERIFIED_OR_UNTRUSTED_CLOSURE_REPORT"
            );

            continue;
        }

        if (incident.effect === "partial_closure") {
            result.warnings.push("PARTIAL_CLOSURE_REPORTED");
        }

        if (incident.type === "accident") {
            result.warnings.push("ACCIDENT_REPORTED");
        }

        if (
            incident.type === "roadworks" ||
            incident.type === "roadwork"
        ) {
            result.warnings.push("ROADWORKS_REPORTED");
        }

        if (affectedDirection === "unknown") {
            result.warnings.push(
                "INCIDENT_DIRECTION_UNCONFIRMED"
            );
        }
    }

    return result;
}

function selectSpeed(edge, now, config, historicalSpeed) {
    const warnings = [];

    // 1. Fresh live traffic observation
    const traffic = edge.traffic;

    if (traffic !== null && traffic !== undefined) {
        const observedAt = parseTimestamp(traffic.observedAt);
        const currentSpeed = traffic.currentSpeedKph;

        if (
            observedAt !== null &&
            isValidPositiveNumber(currentSpeed)
        ) {
            const ageSeconds = (now - observedAt) / 1000;

            if (
                ageSeconds >= 0 &&
                ageSeconds <= config.maxTrafficAgeSeconds
            ) {
                return {
                    speedKph: currentSpeed,
                    source: "LIVE_TRAFFIC",
                    ageSeconds,
                    warnings
                };
            }

            warnings.push(
                ageSeconds < 0
                    ? "TRAFFIC_TIMESTAMP_IN_FUTURE"
                    : "TRAFFIC_DATA_STALE"
            );
        } else {
            warnings.push("INVALID_TRAFFIC_OBSERVATION");
        }
    }

    // 2. Valid historical speed estimate
    if (
        historicalSpeed &&
        historicalSpeed.isValidForCurrentPeriod === true &&
        isValidPositiveNumber(historicalSpeed.speedKph)
    ) {
        return {
            speedKph: historicalSpeed.speedKph,
            source: "HISTORICAL_SPEED",
            ageSeconds: null,
            warnings
        };
    }

    // 3. Road-class fallback
    const fallback =
        config.fallbackSpeedKph[edge.roadClass];

    if (isValidPositiveNumber(fallback)) {
        let selectedSpeed = fallback;

        // Respect the mapped speed limit for fallback estimates.
        if (isValidPositiveNumber(edge.maxSpeedKph)) {
            selectedSpeed = Math.min(
                selectedSpeed,
                edge.maxSpeedKph
            );
        }

        return {
            speedKph: selectedSpeed,
            source: "ROAD_CLASS_FALLBACK",
            ageSeconds: null,
            warnings
        };
    }

    return {
        speedKph: null,
        source: null,
        ageSeconds: null,
        warnings: [
            ...warnings,
            "NO_VALID_SPEED_ESTIMATE"
        ]
    };
}

export function calculateEdgeCost(
    edge,
    {
        now = Date.now(),
        historicalSpeed = null,
        config = {}
    } = {}
) {
    if (!edge || typeof edge !== "object") {
        throw new Error("A valid road edge is required");
    }

    if (!isValidPositiveNumber(edge.lengthMeters)) {
        throw new Error("Invalid edge length");
    }

    const currentTime =
        now instanceof Date ? now.getTime() : now;

    if (!Number.isFinite(currentTime)) {
        throw new Error("Invalid calculation timestamp");
    }

    const activeConfig = {
        ...DEFAULT_CONFIG,
        ...config,
        fallbackSpeedKph: {
            ...DEFAULT_CONFIG.fallbackSpeedKph,
            ...(config.fallbackSpeedKph || {})
        }
    };

    const warnings = [];

    // Step 1: Check ambulance access.
    if (edge.ambulanceAccess === "denied") {
        return {
            edgeId: edge.id,
            availability: "BLOCKED",
            reason: "AMBULANCE_ACCESS_DENIED",
            travelTimeSeconds: null,
            speedKph: null,
            speedSource: null,
            warnings
        };
    }

    const roadClass = edge.roadClass;

    if (
        NON_VEHICLE_ROAD_CLASSES.has(roadClass) &&
        edge.ambulanceAccess !== "allowed"
    ) {
        return {
            edgeId: edge.id,
            availability: "BLOCKED",
            reason: "NON_VEHICLE_ROAD_CLASS",
            travelTimeSeconds: null,
            speedKph: null,
            speedSource: null,
            warnings
        };
    }

    // Step 2: Evaluate incidents.
    const incidentResult = evaluateIncidents(
        edge,
        currentTime
    );

    warnings.push(...incidentResult.warnings);

    if (incidentResult.blocked) {
        return {
            edgeId: edge.id,
            availability: "BLOCKED",
            reason: incidentResult.reason,
            travelTimeSeconds: null,
            speedKph: null,
            speedSource: null,
            warnings
        };
    }

    // Step 3: Select the best available speed.
    const speedResult = selectSpeed(
        edge,
        currentTime,
        activeConfig,
        historicalSpeed
    );

    warnings.push(...speedResult.warnings);

    if (speedResult.speedKph === null) {
        return {
            edgeId: edge.id,
            availability: "UNKNOWN",
            reason: "NO_VALID_SPEED_ESTIMATE",
            travelTimeSeconds: null,
            speedKph: null,
            speedSource: null,
            warnings
        };
    }

    // Step 4: Calculate traversal time.
    const travelTimeSeconds =
        (edge.lengthMeters / speedResult.speedKph) * 3.6;

    return {
        edgeId: edge.id,
        availability: "AVAILABLE",
        reason: "VALID_TRAVEL_COST",
        travelTimeSeconds: Number(
            travelTimeSeconds.toFixed(3)
        ),
        speedKph: speedResult.speedKph,
        speedSource: speedResult.source,
        trafficAgeSeconds: speedResult.ageSeconds,
        warnings
    };
}
