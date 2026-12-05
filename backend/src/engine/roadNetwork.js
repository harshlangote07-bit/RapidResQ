
/**
 * RapidResQ - Road Network Data Model
 *
 * Coordinates use [longitude, latitude].
 * Every edge represents travel in ONE direction.
 *
 * A two-way road must be represented by two directed edges.
 */

export class RoadNetwork {
    constructor() {
        this.nodes = new Map();
        this.edges = new Map();
        this.adjacencyList = new Map();
    }

    // Validate geographic coordinates.
    validateCoordinates(longitude, latitude) {
        if (
            typeof longitude !== "number" ||
            typeof latitude !== "number" ||
            !Number.isFinite(longitude) ||
            !Number.isFinite(latitude) ||
            longitude < -180 ||
            longitude > 180 ||
            latitude < -90 ||
            latitude > 90
        ) {
            throw new Error("Invalid geographic coordinates");
        }
    }

    // Add a road intersection or endpoint.
    addNode({ id, longitude, latitude }) {
        if (!id || typeof id !== "string") {
            throw new Error("Node must have a valid ID");
        }

        this.validateCoordinates(longitude, latitude);

        if (this.nodes.has(id)) {
            throw new Error(`Node already exists: ${id}`);
        }

        const node = Object.freeze({
            id,
            longitude,
            latitude
        });

        this.nodes.set(id, node);
        this.adjacencyList.set(id, []);

        return node;
    }

    // Add one directed road segment.
    addDirectedEdge({
        id,
        fromNode,
        toNode,
        lengthMeters,
        geometry,
        roadClass,
        roadName = null,
        maxSpeedKph = null,
        laneCount = null,
        ambulanceAccess = "unknown",
        source = "OSM"
    }) {
        if (!id || typeof id !== "string") {
            throw new Error("Edge must have a valid ID");
        }

        if (this.edges.has(id)) {
            throw new Error(`Edge already exists: ${id}`);
        }

        if (!this.nodes.has(fromNode)) {
            throw new Error(`Starting node not found: ${fromNode}`);
        }

        if (!this.nodes.has(toNode)) {
            throw new Error(`Ending node not found: ${toNode}`);
        }

        if (fromNode === toNode) {
            throw new Error("Self-loop edges are not supported");
        }

        if (
            typeof lengthMeters !== "number" ||
            !Number.isFinite(lengthMeters) ||
            lengthMeters <= 0
        ) {
            throw new Error("Edge length must be positive");
        }

        if (!roadClass || typeof roadClass !== "string") {
            throw new Error("Road classification is required");
        }

        if (
            maxSpeedKph !== null &&
            (!Number.isFinite(maxSpeedKph) || maxSpeedKph <= 0)
        ) {
            throw new Error("Invalid maximum speed");
        }

        if (
            laneCount !== null &&
            (!Number.isInteger(laneCount) || laneCount <= 0)
        ) {
            throw new Error("Invalid lane count");
        }

        if (!["allowed", "denied", "unknown"].includes(ambulanceAccess)) {
            throw new Error("Invalid ambulance access status");
        }

        if (
            !Array.isArray(geometry) ||
            geometry.length < 2
        ) {
            throw new Error("Edge geometry requires at least two coordinates");
        }

        for (const point of geometry) {
            if (!Array.isArray(point) || point.length !== 2) {
                throw new Error("Invalid geometry coordinate");
            }

            this.validateCoordinates(point[0], point[1]);
        }

        const edge = Object.freeze({
            id,
            fromNode,
            toNode,

            // Static road attributes
            lengthMeters,
            geometry,
            roadClass,
            roadName,
            maxSpeedKph,
            laneCount,
            ambulanceAccess,
            source,

            // Dynamic information is populated later
            traffic: null,
            incidents: [],

            // Routing state is calculated later
            availability: "unknown",
            travelTimeSeconds: null
        });

        this.edges.set(id, edge);
        this.adjacencyList.get(fromNode).push(id);

        return edge;
    }

    getNode(nodeId) {
        return this.nodes.get(nodeId) ?? null;
    }

    getEdge(edgeId) {
        return this.edges.get(edgeId) ?? null;
    }

    // Return all directed edges leaving a node.
    getOutgoingEdges(nodeId) {
        const edgeIds = this.adjacencyList.get(nodeId);

        if (!edgeIds) {
            return [];
        }

        return edgeIds.map(id => this.edges.get(id));
    }

    getStatistics() {
        return {
            totalNodes: this.nodes.size,
            totalDirectedEdges: this.edges.size
        };
    }
}
