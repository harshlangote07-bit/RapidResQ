
const DEFAULT_SPEEDS_KPH = {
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
};

// ------------------------------------------
// MIN HEAP
// ------------------------------------------

class MinHeap {
    constructor() {
        this.items = [];
    }

    push(item) {
        this.items.push(item);

        let index = this.items.length - 1;

        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);

            if (this.items[parent].priority <= item.priority) {
                break;
            }

            this.items[index] = this.items[parent];
            index = parent;
        }

        this.items[index] = item;
    }

    pop() {
        if (this.items.length === 0) return null;

        const minimum = this.items[0];
        const last = this.items.pop();

        if (this.items.length > 0) {
            let index = 0;

            while (true) {
                const left = 2 * index + 1;
                const right = 2 * index + 2;

                if (left >= this.items.length) break;

                let smallest = left;

                if (
                    right < this.items.length &&
                    this.items[right].priority < this.items[left].priority
                ) {
                    smallest = right;
                }

                if (last.priority <= this.items[smallest].priority) {
                    break;
                }

                this.items[index] = this.items[smallest];
                index = smallest;
            }

            this.items[index] = last;
        }

        return minimum;
    }

    get size() {
        return this.items.length;
    }
}

// ------------------------------------------
// DISTANCE / HEURISTIC
// ------------------------------------------

function haversineDistance(a, b) {
    const toRadians = degrees => degrees * Math.PI / 180;

    const lat1 = toRadians(a.latitude);
    const lat2 = toRadians(b.latitude);

    const deltaLat = lat2 - lat1;
    const deltaLon = toRadians(b.longitude - a.longitude);

    const value =
        Math.sin(deltaLat / 2) ** 2 +
        Math.cos(lat1) *
        Math.cos(lat2) *
        Math.sin(deltaLon / 2) ** 2;

    return 6371000 * 2 * Math.atan2(
        Math.sqrt(value),
        Math.sqrt(1 - value)
    );
}

function getHeuristic(node, destination, maxSpeedKph) {
    const distanceMeters = haversineDistance(node, destination);

    const speedMetersPerSecond = maxSpeedKph / 3.6;

    return distanceMeters / speedMetersPerSecond;
}

// ------------------------------------------
// STATE KEY
// ------------------------------------------

function getStateKey(
    nodeId,
    incomingWayId,
    restrictionProgress
) {
    return JSON.stringify([
        nodeId,
        incomingWayId ?? null,
        restrictionProgress
    ]);
}

// ------------------------------------------
// EDGE COST
// ------------------------------------------

function getDefaultEdgeCost(edge) {
    if (
        typeof edge.travelTimeSeconds === "number" &&
        Number.isFinite(edge.travelTimeSeconds) &&
        edge.travelTimeSeconds > 0
    ) {
        return edge.travelTimeSeconds;
    }

    const speed = DEFAULT_SPEEDS_KPH[edge.roadClass];

    if (!speed || !Number.isFinite(edge.lengthMeters)) {
        return null;
    }

    return (edge.lengthMeters / (speed * 1000)) * 3600;
}

function resolveEdgeCost(edge, getEdgeCost) {
    const result = getEdgeCost
        ? getEdgeCost(edge)
        : getDefaultEdgeCost(edge);

    if (result === null || result === undefined) {
        return null;
    }

    if (typeof result === "number") {
        return Number.isFinite(result) && result > 0
            ? result
            : null;
    }

    if (typeof result !== "object") {
        return null;
    }

    if (
        result.blocked === true ||
        result.availability === "BLOCKED" ||
        result.availability === "blocked"
    ) {
        return null;
    }

    const seconds =
        result.travelTimeSeconds ??
        result.costSeconds;

    if (
        typeof seconds !== "number" ||
        !Number.isFinite(seconds) ||
        seconds <= 0
    ) {
        return null;
    }

    return seconds;
}

// ------------------------------------------
// VIA-NODE TURN RESTRICTION INDEX
// ------------------------------------------

function buildTurnRestrictionIndex(turnRestrictions) {
    const noRestrictions = new Map();
    const onlyRestrictions = new Map();

    for (const restriction of turnRestrictions) {
        const key = JSON.stringify([
            restriction.viaNodeId,
            restriction.fromWayId
        ]);

        if (restriction.restriction.startsWith("no_")) {
            if (!noRestrictions.has(key)) {
                noRestrictions.set(key, new Set());
            }

            noRestrictions.get(key).add(restriction.toWayId);
        }

        if (restriction.restriction.startsWith("only_")) {
            if (!onlyRestrictions.has(key)) {
                onlyRestrictions.set(key, new Set());
            }

            onlyRestrictions.get(key).add(restriction.toWayId);
        }
    }

    return {
        noRestrictions,
        onlyRestrictions
    };
}

// ------------------------------------------
// GENERALIZED RESTRICTION INDEX
// ------------------------------------------

function buildGeneralizedRestrictionIndex(normalizedTurnRestrictions) {
    const restrictions = [];
    const onlyRestrictionGroups = new Map();

    for (const restriction of normalizedTurnRestrictions) {
        // Conditional restrictions require time/vehicle evaluation.
        // Do not enforce them permanently until their conditions can be evaluated.

        if (
            restriction.supportStatus !== "SUPPORTED" ||
            restriction.requiresConditionalEvaluation === true
        ) {
            continue;
        }

        if (
            !Array.isArray(restriction.wayChain) ||
            !Array.isArray(restriction.junctionNodeIds) ||
            restriction.wayChain.length < 2 ||
            restriction.junctionNodeIds.length !==
                restriction.wayChain.length - 1
        ) {
            continue;
        }

        const restrictionType = restriction.restriction;

        if (
            typeof restrictionType !== "string" ||
            (!restrictionType.startsWith("no_") &&
                !restrictionType.startsWith("only_"))
        ) {
            continue;
        }

        const wayChain = [...restriction.wayChain];
        const junctionNodeIds = [...restriction.junctionNodeIds];

        if (restrictionType.startsWith("no_")) {
            restrictions.push({
                relationId: restriction.relationId,
                relationIds: [restriction.relationId],
                restriction: restrictionType,
                wayChain,
                junctionNodeIds
            });

            continue;
        }

        /*
         * Multiple only_* relations with the same from/via sequence but
         * different to ways represent alternative permitted exits.
         * Group them so the router applies a union of allowed to ways.
         */
        const restrictionPrefix = wayChain.slice(0, -1);
        const groupKey = JSON.stringify([
            restrictionPrefix,
            junctionNodeIds
        ]);

        let group = onlyRestrictionGroups.get(groupKey);

        if (!group) {
            group = {
                relationId: restriction.relationId,
                relationIds: [],
                restriction: restrictionType,
                wayChain,
                junctionNodeIds,
                toWayIds: new Set()
            };

            onlyRestrictionGroups.set(groupKey, group);
        }

        const toWayId = wayChain[wayChain.length - 1];

        group.toWayIds.add(toWayId);
        group.relationIds.push(restriction.relationId);
    }

    for (const group of onlyRestrictionGroups.values()) {
        restrictions.push({
            ...group,
            toWayIds: [...group.toWayIds]
        });
    }

    return restrictions;
}

// ------------------------------------------
// GENERALIZED RESTRICTION PROGRESS
// ------------------------------------------

function advanceGeneralizedRestrictionState(
    currentProgress,
    currentNodeId,
    edge,
    outgoingWayId,
    restrictions
) {
    const nextProgress = [...currentProgress];

    for (let i = 0; i < restrictions.length; i++) {
        const restriction = restrictions[i];

        const wayChain = restriction.wayChain;
        const junctions = restriction.junctionNodeIds;

        const progress = currentProgress[i] ?? 0;

        const isNoRestriction =
            restriction.restriction.startsWith("no_");

        const isOnlyRestriction =
            restriction.restriction.startsWith("only_");

        // ----------------------------------
        // CASE 1: Restriction not started
        // ----------------------------------

        if (progress === 0) {
            if (
                outgoingWayId === wayChain[0] &&
                edge.toNode === junctions[0]
            ) {
                nextProgress[i] = 1;
            }

            continue;
        }

        // ----------------------------------
        // CASE 2: Reached final junction
        // ----------------------------------

        if (progress === wayChain.length - 1) {
            const isToWay = isOnlyRestriction
                ? (
                    restriction.toWayIds
                        ? restriction.toWayIds.includes(outgoingWayId)
                        : outgoingWayId === wayChain[wayChain.length - 1]
                )
                : outgoingWayId === wayChain[wayChain.length - 1];

            // NO restriction:
            // Reject the prohibited outgoing way.

            if (isNoRestriction && isToWay) {
                return null;
            }

            // ONLY restriction:
            // Reject every outgoing way except the permitted ones.

            if (isOnlyRestriction && !isToWay) {
                return null;
            }

            // The restriction has been completed or left.
            nextProgress[i] = 0;

            continue;
        }

        // ----------------------------------
        // CASE 3: Continue through expected
        // way in the restriction sequence
        // ----------------------------------

        const expectedWay = wayChain[progress];
        const expectedJunction = junctions[progress];

        if (outgoingWayId === expectedWay) {
            // Progress only when the expected junction is reached.
            // Multiple edges belonging to the same OSM way are allowed.

            if (edge.toNode === expectedJunction) {
                nextProgress[i] = progress + 1;
            }
        } else {
            // The expected sequence was interrupted.
            nextProgress[i] = 0;

            // Check whether this edge starts a new occurrence
            // of the restriction sequence.

            if (
                outgoingWayId === wayChain[0] &&
                edge.toNode === junctions[0]
            ) {
                nextProgress[i] = 1;
            }
        }
    }

    return nextProgress;
}

// ------------------------------------------
// LEGACY VIA-NODE TURN VALIDATION
// ------------------------------------------

function isTurnAllowed(
    currentNodeId,
    incomingWayId,
    outgoingWayId,
    restrictionIndex
) {
    if (!incomingWayId || !outgoingWayId) {
        return true;
    }

    const key = JSON.stringify([
        currentNodeId,
        incomingWayId
    ]);

    const prohibitedWays =
        restrictionIndex.noRestrictions.get(key);

    if (prohibitedWays?.has(outgoingWayId)) {
        return false;
    }

    const allowedWays =
        restrictionIndex.onlyRestrictions.get(key);

    if (allowedWays && !allowedWays.has(outgoingWayId)) {
        return false;
    }

    return true;
}

// ------------------------------------------
// ASTAR ROUTER
// ------------------------------------------

export function findRoute({
    network,
    startNodeId,
    destinationNodeId,
    edgeToOsmWay,
    turnRestrictions = [],
    normalizedTurnRestrictions = [],
    getEdgeCost = null,
    maxHeuristicSpeedKph = 200
}) {
    if (!network || !edgeToOsmWay) {
        throw new Error("Network and edgeToOsmWay are required.");
    }

    if (
        !Number.isFinite(maxHeuristicSpeedKph) ||
        maxHeuristicSpeedKph <= 0
    ) {
        throw new Error("Invalid heuristic speed.");
    }

    const startNode = network.getNode(startNodeId);
    const destinationNode = network.getNode(destinationNodeId);

    if (!startNode || !destinationNode) {
        throw new Error("Start or destination node does not exist.");
    }

    if (startNodeId === destinationNodeId) {
        return {
            success: true,
            nodes: [startNodeId],
            edges: [],
            geometry: [],
            totalDistanceMeters: 0,
            totalTravelTimeSeconds: 0,
            exploredStates: 0
        };
    }

    // Build both restriction indexes.

    const restrictionIndex =
        buildTurnRestrictionIndex(turnRestrictions);

    const generalizedRestrictions =
        buildGeneralizedRestrictionIndex(normalizedTurnRestrictions);

    const openSet = new MinHeap();

    const gScore = new Map();
    const cameFrom = new Map();

    // ----------------------------------
    // INITIAL A* STATE
    // ----------------------------------

    const initialRestrictionProgress =
        generalizedRestrictions.map(() => 0);

    const startState = {
        nodeId: startNodeId,
        incomingWayId: null,
        restrictionProgress: initialRestrictionProgress
    };

    const startKey = getStateKey(
        startNodeId,
        null,
        initialRestrictionProgress
    );

    gScore.set(startKey, 0);

    openSet.push({
        ...startState,
        key: startKey,
        priority: getHeuristic(
            startNode,
            destinationNode,
            maxHeuristicSpeedKph
        )
    });

    let exploredStates = 0;

    // ----------------------------------
    // A* SEARCH
    // ----------------------------------

    while (openSet.size > 0) {
        const current = openSet.pop();

        const currentCost = gScore.get(current.key);

        if (currentCost === undefined) {
            continue;
        }

        const currentNode = network.getNode(current.nodeId);

        if (!currentNode) continue;

        exploredStates++;

        // Destination reached.

        if (current.nodeId === destinationNodeId) {
            return reconstructRoute(
                current.key,
                cameFrom,
                gScore,
                network,
                exploredStates
            );
        }

        const outgoingEdges =
            network.getOutgoingEdges(current.nodeId);

        for (const edge of outgoingEdges) {

            // ----------------------------------
            // 1. BLOCKED ROAD CHECK
            // ----------------------------------

            if (
                edge.availability === "BLOCKED" ||
                edge.availability === "blocked" ||
                edge.ambulanceAccess === "denied"
            ) {
                continue;
            }

            const nextWayId = edgeToOsmWay.get(edge.id);

            // ----------------------------------
            // 2. VIA-NODE RESTRICTION CHECK
            // ----------------------------------

            if (
                !isTurnAllowed(
                    current.nodeId,
                    current.incomingWayId,
                    nextWayId,
                    restrictionIndex
                )
            ) {
                continue;
            }

            // ----------------------------------
            // 3. GENERALIZED RESTRICTION CHECK
            // ----------------------------------

            const nextRestrictionProgress =
                advanceGeneralizedRestrictionState(
                    current.restrictionProgress,
                    current.nodeId,
                    edge,
                    nextWayId,
                    generalizedRestrictions
                );

            // null means a restriction prohibits this transition.

            if (nextRestrictionProgress === null) {
                continue;
            }

            // ----------------------------------
            // 4. EDGE COST
            // ----------------------------------

            const edgeCost = resolveEdgeCost(
                edge,
                getEdgeCost
            );

            if (edgeCost === null) continue;

            const nextNode = network.getNode(edge.toNode);

            if (!nextNode) continue;

            const tentativeCost = currentCost + edgeCost;

            // ----------------------------------
            // 5. NEXT STATE
            // ----------------------------------

            const nextKey = getStateKey(
                edge.toNode,
                nextWayId,
                nextRestrictionProgress
            );

            const previousBest = gScore.get(nextKey);

            if (
                previousBest !== undefined &&
                tentativeCost >= previousBest
            ) {
                continue;
            }

            gScore.set(nextKey, tentativeCost);

            cameFrom.set(nextKey, {
                previousKey: current.key,
                edge
            });

            // ----------------------------------
            // 6. HEURISTIC AND OPEN SET
            // ----------------------------------

            const heuristic = getHeuristic(
                nextNode,
                destinationNode,
                maxHeuristicSpeedKph
            );

            openSet.push({
                nodeId: edge.toNode,
                incomingWayId: nextWayId,
                restrictionProgress: nextRestrictionProgress,
                key: nextKey,
                priority: tentativeCost + heuristic
            });
        }
    }

    // ----------------------------------
    // NO VALID ROUTE
    // ----------------------------------

    return {
        success: false,
        message: "No valid route found.",
        nodes: [],
        edges: [],
        geometry: [],
        totalDistanceMeters: null,
        totalTravelTimeSeconds: null,
        exploredStates
    };
}

// ------------------------------------------
// ROUTE RECONSTRUCTION
// ------------------------------------------

function reconstructRoute(
    goalKey,
    cameFrom,
    gScore,
    network,
    exploredStates
) {
    const routeEdges = [];
    const routeNodes = [];

    let currentKey = goalKey;

    while (cameFrom.has(currentKey)) {
        const step = cameFrom.get(currentKey);

        routeEdges.push(step.edge);
        currentKey = step.previousKey;
    }

    routeEdges.reverse();

    const firstNodeId = JSON.parse(currentKey)[0];

    routeNodes.push(firstNodeId);

    for (const edge of routeEdges) {
        routeNodes.push(edge.toNode);
    }

    const totalDistanceMeters = routeEdges.reduce(
        (total, edge) => total + edge.lengthMeters,
        0
    );

    const goalCost = gScore.get(goalKey);

    return {
        success: true,
        nodes: routeNodes,
        edges: routeEdges,
        geometry: routeEdges.map(edge => edge.geometry),
        totalDistanceMeters,
        totalTravelTimeSeconds: goalCost,
        exploredStates
    };
}


