#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pg from "pg";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

// Configuración de la base de datos
const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
        rejectUnauthorized: false
    }
});

const server = new Server(
    {
        name: "mcp-postgres-server",
        version: "1.0.0",
    },
    {
        capabilities: {
            tools: {},
        },
    }
);

// Definición de esquemas de validación de herramientas
const ListSchemasSchema = z.object({});

const ListTablesSchema = z.object({
    schema: z.string().optional().default("public"),
});

const DescribeTableSchema = z.object({
    tableName: z.string(),
    schema: z.string().optional().default("public"),
});

const ReadQuerySchema = z.object({
    query: z.string().describe("Consulta SELECT a ejecutar"),
});

const WriteQuerySchema = z.object({
    query: z.string().describe("Consulta SQL de modificación (INSERT, UPDATE, DELETE, CREATE, ALTER, etc)"),
});

// Manejador de lista de herramientas
server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: "list_schemas",
                description: "Lista todos los esquemas disponibles en la base de datos. Úselo primero para descubrir esquemas no públicos.",
                inputSchema: {
                    type: "object",
                    properties: {},
                },
            },
            {
                name: "list_tables",
                description: "Lista todas las tablas en un esquema específico (por defecto 'public').",
                inputSchema: {
                    type: "object",
                    properties: {
                        schema: {
                            type: "string",
                            description: "Nombre del esquema (default: public)",
                        },
                    },
                },
            },
            {
                name: "describe_table",
                description: "Obtiene información detallada de una tabla: columnas, tipos de datos, nulos. CRÍTICO para ver la nomenclatura de columnas antes de generar código.",
                inputSchema: {
                    type: "object",
                    properties: {
                        tableName: {
                            type: "string",
                            description: "Nombre de la tabla a inspeccionar",
                        },
                        schema: {
                            type: "string",
                            description: "Esquema de la tabla (default: public)",
                        },
                    },
                    required: ["tableName"],
                },
            },
            {
                name: "read_query",
                description: "Ejecuta una consulta SQL de solo lectura (SELECT). RECOMENDACIÓN: Use nombres de tabla completamente calificados (esquema.tabla) si no están en public.",
                inputSchema: {
                    type: "object",
                    properties: {
                        query: {
                            type: "string",
                            description: "Sentencia SELECT SQL completa",
                        },
                    },
                    required: ["query"],
                },
            },
            {
                name: "write_query",
                description: "Ejecuta sentencias SQL de modificación (DDL/DML). Asegúrese de seguir las convenciones de nombres existentes.",
                inputSchema: {
                    type: "object",
                    properties: {
                        query: {
                            type: "string",
                            description: "Sentencia SQL (CREATE, ALTER, INSERT, etc)",
                        },
                    },
                    required: ["query"],
                },
            },
        ],
    };
});

// Manejador de llamada de herramientas
server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
        if (name === "list_schemas") {
            const query = `
        SELECT schema_name 
        FROM information_schema.schemata 
        WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast') 
        ORDER BY schema_name;
      `;
            const result = await pool.query(query);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result.rows.map(r => r.schema_name), null, 2),
                    },
                ],
            };
        }

        if (name === "list_tables") {
            const { schema } = ListTablesSchema.parse(args);
            const query = `
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = $1 
        ORDER BY table_name;
      `;
            const result = await pool.query(query, [schema]);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result.rows.map(r => r.table_name), null, 2),
                    },
                ],
            };
        }

        if (name === "describe_table") {
            const { tableName, schema } = DescribeTableSchema.parse(args);
            // Obtener columnas
            const query = `
        SELECT column_name, data_type, is_nullable, column_default
        FROM information_schema.columns 
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position;
      `;
            const result = await pool.query(query, [schema, tableName]);

            if (result.rows.length === 0) {
                return {
                    content: [
                        {
                            type: "text",
                            text: `No se encontró la tabla '${tableName}' en el esquema '${schema}'.`,
                        },
                    ],
                    isError: true,
                };
            }

            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result.rows, null, 2),
                    },
                ],
            };
        }

        if (name === "read_query") {
            const { query } = ReadQuerySchema.parse(args);
            if (!query.trim().toLowerCase().startsWith("select")) {
                throw new Error("La herramienta read_query solo permite sentencias SELECT.");
            }
            const result = await pool.query(query);
            return {
                content: [
                    {
                        type: "text",
                        text: JSON.stringify(result.rows, null, 2),
                    },
                ],
            };
        }

        if (name === "write_query") {
            const { query } = WriteQuerySchema.parse(args);
            const result = await pool.query(query);

            // Si es un array (múltiples queries), tomamos el último o lo resumimos
            if (Array.isArray(result)) {
                const summary = result.map((r, i) => `Query ${i + 1}: ${r.command} ${r.rowCount !== null ? `(${r.rowCount} rows)` : ''}`).join('\n');
                return {
                    content: [
                        {
                            type: "text",
                            text: `Se ejecutaron ${result.length} sentencias exitosamente:\n${summary}`,
                        },
                    ],
                };
            }

            // Para DDL/DML, result.rows puede estar vacío o contener retorno si se usa RETURNING
            const responseText = result.rows.length > 0
                ? JSON.stringify(result.rows, null, 2)
                : `Comando ejecutado exitosamente. Filas afectadas: ${result.rowCount}`;

            return {
                content: [
                    {
                        type: "text",
                        text: responseText,
                    },
                ],
            };
        }

        throw new Error(`Herramienta desconocida: ${name}`);
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
            content: [
                {
                    type: "text",
                    text: `Error al ejecutar ${name}: ${errorMessage}`,
                },
            ],
            isError: true,
        };
    }
});

// Iniciar servidor
async function run() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // console.error("MCP Postgres Server ejecutándose en stdio...");
}

run().catch((error) => {
    console.error("Error fatal en el servidor:", error);
    process.exit(1);
});
