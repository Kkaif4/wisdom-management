import { prisma } from "../../lib/prisma";
import { AccountService } from "../accounts/account.service";
import { EnrollmentRepository } from "../enrollment/enrollment.repository";
import {
  PaymentMode,
  ReceiptStatus,
  TransactionType,
  Prisma,
} from "@/prisma/generated";

// ──────────────────────────────────────────────────────────────────────
// Receipt Service — Enrollment-Aware
//
// All receipts are now linked to a StudentEnrollment.
// Fee payments update enrollment.totalPaid ONLY when the income
// category has affectsTuition === true.
// ──────────────────────────────────────────────────────────────────────

export class ReceiptService {
  /**
   * Collects a fee payment. Updates the enrollment's totalPaid.
   */
  static async collectFee(params: {
    studentEnrollmentId: string;
    studentId?: string;
    category: string;
    incomeCategoryId?: string;
    organizationId: string;
    userId: string;
    amount: Prisma.Decimal;
    paymentMode: PaymentMode;
    receiptNumber: string;
    date: Date;
    remarks?: string;
  }) {
    const {
      studentEnrollmentId,
      studentId,
      category,
      incomeCategoryId,
      organizationId,
      userId,
      amount,
      paymentMode,
      receiptNumber,
      date,
      remarks,
    } = params;

    return await prisma.$transaction(
      async (tx) => {
        // 1. Create Receipt linked to enrollment
        const receipt = await tx.receipt.create({
          data: {
            receiptNumber,
            amount,
            paymentMode,
            category,
            incomeCategoryId,
            date,
            remarks,
            studentEnrollmentId,
            studentId,
            organizationId,
            createdBy: userId,
          },
        });

        // 2. Update Enrollment totalPaid (Only if category affects tuition)
        let shouldAffectTuition = false;
        if (incomeCategoryId) {
          const incomeCategory = await tx.incomeCategory.findUnique({
            where: { id: incomeCategoryId },
            select: { affectsTuition: true },
          });
          shouldAffectTuition = incomeCategory?.affectsTuition ?? false;
        } else {
          // Fallback for legacy: check category string
          shouldAffectTuition = [
            "Tuition Fee",
            "Student Dues",
            "Previous Fee",
            "Previous Tuition Fee",
          ].includes(category);
        }

        if (shouldAffectTuition) {
          await tx.studentEnrollment.update({
            where: { id: studentEnrollmentId },
            data: {
              totalPaid: { increment: amount },
            },
          });
        }

        // 3. Update Organization Balance
        const accountType = paymentMode === "CASH" ? "CASH" : "BANK";
        const balanceAfter = await AccountService.updateBalance({
          tx,
          organizationId,
          accountType,
          amount,
          mutationType: "INCREASE",
        });

        // 4. Log Transaction History with enrollment context
        const transactionType =
          category === "Tuition Fee" ? "FEE_COLLECTION" : "OTHER_INCOME";
        await AccountService.logTransaction({
          tx,
          organizationId,
          userId,
          type: transactionType as TransactionType,
          impactedAccount: accountType,
          debitAmount: amount,
          balanceAfter,
          description: `${category} receipt: ${receiptNumber}`,
          receiptId: receipt.id,
          studentEnrollmentId,
        });

        return receipt;
      },
      {
        maxWait: 15000,
        timeout: 20000,
      },
    );
  }

  /**
   * Cancels a receipt and reverses all impacts on enrollment and balance.
   */
  static async cancelReceipt(params: {
    receiptId: string;
    userId: string;
    reason: string;
  }) {
    const { receiptId, userId, reason } = params;

    return await prisma.$transaction(
      async (tx) => {
        const receipt = await tx.receipt.findUniqueOrThrow({
          where: { id: receiptId },
          include: { student: true, studentEnrollment: true },
        });

        if (receipt.status === ReceiptStatus.CANCELLED) {
          throw new Error("Receipt is already cancelled");
        }

        // 1. Update Receipt Status
        const updatedReceipt = await tx.receipt.update({
          where: { id: receiptId },
          data: {
            status: ReceiptStatus.CANCELLED,
            cancelledAt: new Date(),
            cancelledBy: userId,
            remarks: receipt.remarks
              ? `${receipt.remarks} | CANCELLED: ${reason}`
              : `CANCELLED: ${reason}`,
          },
        });

        // 2. Reverse Enrollment totalPaid (Only if category affects tuition)
        let shouldAffectTuition = false;
        if (receipt.incomeCategoryId) {
          const incomeCategory = await tx.incomeCategory.findUnique({
            where: { id: receipt.incomeCategoryId },
            select: { affectsTuition: true },
          });
          shouldAffectTuition = incomeCategory?.affectsTuition ?? false;
        } else {
          // Fallback for legacy: check category string
          shouldAffectTuition = [
            "Tuition Fee",
            "Student Dues",
            "Previous Fee",
            "Previous Tuition Fee",
          ].includes(receipt.category);
        }

        if (shouldAffectTuition) {
          await tx.studentEnrollment.update({
            where: { id: receipt.studentEnrollmentId },
            data: {
              totalPaid: { decrement: receipt.amount },
            },
          });
        }

        // 3. Reverse Organization Balance
        const accountType = receipt.paymentMode === "CASH" ? "CASH" : "BANK";
        const balanceAfter = await AccountService.updateBalance({
          tx,
          organizationId: receipt.organizationId,
          accountType,
          amount: receipt.amount,
          mutationType: "DECREASE",
        });

        // 4. Log Reversal in Transaction History
        const transactionType =
          receipt.category === "Tuition Fee"
            ? "FEE_COLLECTION"
            : "OTHER_INCOME";
        await AccountService.logTransaction({
          tx,
          organizationId: receipt.organizationId,
          userId,
          type: transactionType as TransactionType,
          impactedAccount: accountType,
          creditAmount: receipt.amount,
          balanceAfter,
          description: `REVERSAL: Receipt ${receipt.receiptNumber} (${receipt.category}) cancelled. Reason: ${reason}`,
          receiptId: receipt.id,
          studentEnrollmentId: receipt.studentEnrollmentId,
        });

        return updatedReceipt;
      },
      {
        maxWait: 15000,
        timeout: 20000,
      },
    );
  }

  /**
   * Hard-deletes a receipt, removes all linked ledger entries, reverses enrollment
   * totalPaid (when active & tuition-affecting), and recalculates account balances.
   */
  static async deleteReceipt(params: {
    receiptId: string;
    organizationId: string;
  }) {
    const { receiptId, organizationId } = params;

    return await prisma.$transaction(
      async (tx) => {
        const receipt = await tx.receipt.findUnique({
          where: { id: receiptId },
          include: {
            incomeCategory: { select: { affectsTuition: true } },
            studentEnrollment: { select: { id: true, totalPaid: true } },
            transactions: { select: { id: true, impactedAccount: true } },
          },
        });

        if (!receipt || receipt.organizationId !== organizationId) {
          throw new Error("Receipt not found");
        }

        // Track every account touched by this receipt's ledger rows (plus paymentMode fallback)
        const impactedAccounts = new Set<"CASH" | "BANK">();
        impactedAccounts.add(receipt.paymentMode === "CASH" ? "CASH" : "BANK");
        for (const t of receipt.transactions) {
          impactedAccounts.add(t.impactedAccount === "CASH" ? "CASH" : "BANK");
        }

        // 1. Reverse StudentEnrollment totalPaid if receipt was ACTIVE and affects tuition
        if (receipt.status === ReceiptStatus.ACTIVE) {
          const shouldAffectTuition = receipt.incomeCategoryId
            ? (receipt.incomeCategory?.affectsTuition ?? false)
            : [
                "Tuition Fee",
                "Student Dues",
                "Previous Fee",
                "Previous Tuition Fee",
              ].includes(receipt.category);

          if (shouldAffectTuition && receipt.studentEnrollment) {
            const currentPaid = new Prisma.Decimal(
              receipt.studentEnrollment.totalPaid,
            );
            const nextPaid = currentPaid.minus(receipt.amount);
            await tx.studentEnrollment.update({
              where: { id: receipt.studentEnrollmentId },
              data: {
                totalPaid: nextPaid.isNegative()
                  ? new Prisma.Decimal(0)
                  : nextPaid,
              },
            });
          }
        }

        // 2. Delete all TransactionHistory (ledger) rows linked to this receipt
        await tx.transactionHistory.deleteMany({
          where: {
            receiptId: receipt.id,
            organizationId,
          },
        });

        // 3. Delete the Receipt itself
        await tx.receipt.delete({
          where: { id: receipt.id },
        });

        // 4. Recalculate running balanceAfter for impacted account(s) and sync Org balances
        const org = await tx.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: {
            openingCashBalance: true,
            openingBankBalance: true,
          },
        });

        const orgBalanceUpdate: Record<string, any> = {};

        for (const account of impactedAccounts) {
          let running = new Prisma.Decimal(
            account === "CASH"
              ? org.openingCashBalance
              : org.openingBankBalance,
          );

          const remainingTxs = await tx.transactionHistory.findMany({
            where: {
              organizationId,
              impactedAccount: account,
            },
            orderBy: [{ date: "asc" }, { createdAt: "asc" }],
            select: {
              id: true,
              debitAmount: true,
              creditAmount: true,
              balanceAfter: true,
            },
          });

          for (const row of remainingTxs) {
            running = running
              .plus(new Prisma.Decimal(row.debitAmount))
              .minus(new Prisma.Decimal(row.creditAmount));

            if (!new Prisma.Decimal(row.balanceAfter).equals(running)) {
              await tx.transactionHistory.update({
                where: { id: row.id },
                data: { balanceAfter: running },
              });
            }
          }

          if (account === "CASH") {
            orgBalanceUpdate.currentCashBalance = running;
          } else {
            orgBalanceUpdate.currentBankBalance = running;
          }
        }

        const totalRemainingTx = await tx.transactionHistory.count({
          where: { organizationId },
        });
        if (totalRemainingTx === 0) {
          orgBalanceUpdate.isFirstTransactionDone = false;
        }

        await tx.organization.update({
          where: { id: organizationId },
          data: orgBalanceUpdate,
        });

        return {
          deletedId: receipt.id,
          receiptNumber: receipt.receiptNumber,
        };
      },
      {
        maxWait: 15000,
        timeout: 20000,
      },
    );
  }

  /**
   * Lists receipts with enrollment and student context.
   */
  static async listReceipts(organizationId: string) {
    return await prisma.receipt.findMany({
      where: { organizationId },
      include: {
        student: { select: { name: true, grNo: true } },
        studentEnrollment: {
          include: {
            class: { select: { name: true } },
            division: { select: { name: true } },
            academicSession: { select: { name: true } },
          },
        },
        createdByUser: { select: { name: true } },
      },
      orderBy: { date: "desc" },
      take: 50,
    });
  }
}
