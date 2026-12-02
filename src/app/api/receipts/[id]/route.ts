import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { ReceiptService } from "@/modules/students/receipt.service";
import { NextResponse } from "next/server";

async function resolveReceiptId(req: Request, params: any): Promise<string | null> {
  const resolvedParams = await Promise.resolve(params);
  let id = resolvedParams?.id;
  if (!id || typeof id !== "string") {
    const url = new URL(req.url);
    const pathParts = url.pathname.split("/").filter(Boolean);
    const idFromUrl = pathParts[pathParts.length - 1];
    if (idFromUrl && typeof idFromUrl === "string") {
      id = idFromUrl;
    }
  }
  return id && typeof id === "string" ? id : null;
}

export const GET = auth(async (req, { params }: any) => {
  if (!req.auth?.user?.organizationId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const id = await resolveReceiptId(req, params);
  if (!id) {
    return NextResponse.json({ error: "Receipt ID is required" }, { status: 400 });
  }

  try {
    const receipt = await prisma.receipt.findUniqueOrThrow({
      where: { id, organizationId: req.auth.user.organizationId },
      include: {
        student: true,
        organization: true,
      },
    });

    return NextResponse.json(receipt);
  } catch (error: any) {
    return NextResponse.json(
      { error: "Failed to fetch receipt" },
      { status: 500 },
    );
  }
});

export const DELETE = auth(async (req, { params }: any) => {
  if (!req.auth?.user?.organizationId || !req.auth?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const id = await resolveReceiptId(req, params);
  if (!id) {
    return NextResponse.json(
      { error: "Receipt ID is missing or invalid." },
      { status: 400 },
    );
  }

  try {
    const result = await ReceiptService.deleteReceipt({
      receiptId: id,
      organizationId: req.auth.user.organizationId,
    });

    return NextResponse.json({
      success: true,
      ...result,
    });
  } catch (error: any) {
    const status = error?.message === "Receipt not found" ? 404 : 500;
    return NextResponse.json(
      { error: error.message || "Failed to delete receipt" },
      { status },
    );
  }
});
